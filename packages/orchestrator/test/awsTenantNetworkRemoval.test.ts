import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AwsTenantApiError,
  NETWORK_STACK_NAME,
  StackWaitTimeoutError,
  createStackRunner,
  createAwsHostingDeployPort,
  createTenantNetworkRemoval,
  isDeleteFailed,
  isNetworkStackBusy,
  type DeployReleaseInput,
} from '../src/index';
import { AWS_ACCOUNT, AWS_ORG, AWS_REGION, awsAdapterHarness } from './contract/awsHostingHarness';

// MOTIR-13738 — the idle network's removal over the fake tenant account: what
// counts as using the network, a delete that is asked for and not waited for,
// and the deploys and image pushes that come after it or during it. When the
// sweep may ask is Motir's (`tests/hosting/tenantNetworkSweepService.test.ts`).

const RID = 'cmrepo1';
const APP = `mh-${RID}`;
const PRODUCTION = { kind: 'production' } as const;
const PREVIEW = { kind: 'preview', pullRequest: 4 } as const;
const DIGEST = `sha256:${'a'.repeat(64)}`;

function release(over: Partial<DeployReleaseInput> = {}): DeployReleaseInput {
  return {
    appRef: APP,
    environment: PRODUCTION,
    artifact: { kind: 'image', ref: `mh/${RID}/production:sha`, digest: DIGEST },
    runtime: {
      port: 3000,
      healthCheck: { path: '/' },
      startCommand: 'node server.js',
      database: { kind: 'postgres' },
      requires: { websockets: false, backgroundWork: false },
    },
    env: [],
    idle: { mode: 'suspend', idleSeconds: 300 },
    shape: 'function',
    ...over,
  };
}

function world() {
  const h = awsAdapterHarness();
  const removal = createTenantNetworkRemoval({
    clientsFor: () => h.fakes,
    region: AWS_REGION,
    sleep: async () => undefined,
  });
  const cfn = h.fakes.cloudformation;
  const status = () => cfn.stacks.get(NETWORK_STACK_NAME)?.status ?? null;
  const creates = () => cfn.calls.filter((c) => c === `createStack:${NETWORK_STACK_NAME}`).length;
  return { ...h, removal, cfn, status, creates };
}

afterEach(() => vi.useRealTimers());

describe('what uses the network', () => {
  it('names releases and databases, and neither the registry nor another’s stack', async () => {
    const w = world();
    await w.port.ensureApp({ repositoryId: RID, environment: PRODUCTION });
    expect(await w.removal.read(AWS_ACCOUNT)).toEqual({
      usedBy: [],
      network: { status: 'CREATE_COMPLETE', leftBehind: [] },
    });

    await w.port.deploy(release());
    await w.port.deploy(
      release({
        appRef: `${APP}-pr4`,
        environment: PREVIEW,
        shape: 'container',
        idle: { mode: 'always_on' },
      }),
    );
    const tags = { 'motir:organization': AWS_ORG, 'motir:repository': RID };
    await w.cfn.createStack({
      name: 'motir-something-new',
      templateBody: '{}',
      parameters: {},
      tags,
    });
    await w.cfn.createStack({ name: 'StackSet-other', templateBody: '{}', parameters: {}, tags });
    expect((await w.removal.read(AWS_ACCOUNT)).usedBy).toEqual([
      `motir-database-${RID}`,
      `motir-database-${RID}-pr4`,
      `motir-release-${APP}`,
      `motir-release-${APP}-pr4`,
      'motir-something-new',
    ]);
  });

  it('answers no network for an account that has none, and one deleted since', async () => {
    const w = world();
    expect(await w.removal.read(AWS_ACCOUNT)).toEqual({ usedBy: [], network: null });
    expect(await w.removal.requestDelete(AWS_ACCOUNT)).toBeNull();
    expect(w.cfn.calls).not.toContain(`deleteStack:${NETWORK_STACK_NAME}`);
  });

  it('calls a stack still being worked on busy, and a finished or failed one not', () => {
    const busy = (status: string) => isNetworkStackBusy({ status, leftBehind: [] });
    expect(['CREATE_IN_PROGRESS', 'DELETE_IN_PROGRESS', 'REVIEW_IN_PROGRESS'].map(busy)).toEqual([
      true,
      true,
      true,
    ]);
    expect(['CREATE_COMPLETE', 'DELETE_FAILED', 'ROLLBACK_COMPLETE'].map(busy)).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe('asking for the delete', () => {
  it('returns once it has begun, without waiting for its end, and asks once', async () => {
    const w = world();
    await w.port.ensureApp({ repositoryId: RID, environment: PRODUCTION });
    w.cfn.pollsToSettle = 5;
    expect(await w.removal.requestDelete(AWS_ACCOUNT)).toEqual({
      status: 'DELETE_IN_PROGRESS',
      leftBehind: [],
    });
    expect(w.status()).toBe('DELETE_IN_PROGRESS');
    // Already going: not asked for again.
    await w.removal.requestDelete(AWS_ACCOUNT);
    expect(w.cfn.calls.filter((c) => c.startsWith('deleteStack'))).toHaveLength(1);
    // The registry and everything else in the account is left as it was.
    expect([...w.cfn.stacks.keys()].sort()).toEqual([NETWORK_STACK_NAME, `motir-registry-${RID}`]);
  });

  it('names what a failed delete left behind, and deletes again when asked again', async () => {
    const w = world();
    await w.port.ensureApp({ repositoryId: RID, environment: PRODUCTION });
    w.cfn.failNextDelete(NETWORK_STACK_NAME, ['Vpc', 'PublicSubnetA']);
    const failed = await w.removal.requestDelete(AWS_ACCOUNT);
    expect(failed).toEqual({ status: 'DELETE_FAILED', leftBehind: ['Vpc', 'PublicSubnetA'] });
    expect(isDeleteFailed(failed!.status)).toBe(true);
    expect((await w.removal.read(AWS_ACCOUNT)).network).toEqual(failed);

    // The same resources fail again: still there after every look, still named.
    w.cfn.failNextDelete(NETWORK_STACK_NAME, ['Vpc']);
    expect(await w.removal.requestDelete(AWS_ACCOUNT)).toEqual({
      status: 'DELETE_FAILED',
      leftBehind: ['Vpc'],
    });
    expect(await w.removal.requestDelete(AWS_ACCOUNT)).toBeNull();
    expect(w.status()).toBeNull();
  });

  it('looks again every two seconds, on the wall clock, while the delete does not show yet', async () => {
    vi.useFakeTimers();
    const h = awsAdapterHarness();
    await h.port.ensureApp({ repositoryId: RID, environment: PRODUCTION });
    const removal = createTenantNetworkRemoval({
      clientsFor: () => ({
        ...h.fakes,
        cloudformation: {
          ...h.fakes.cloudformation,
          deleteStack: async (name) => {
            setTimeout(
              () => h.fakes.cloudformation.setStatus(name, 'DELETE_IN_PROGRESS', 9),
              3_000,
            );
          },
        },
      }),
      region: AWS_REGION,
    });
    const asked = removal.requestDelete(AWS_ACCOUNT);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await asked).toEqual({ status: 'DELETE_IN_PROGRESS', leftBehind: [] });
  });

  it('throws when the delete never shows', async () => {
    const h = awsAdapterHarness();
    await h.port.ensureApp({ repositoryId: RID, environment: PRODUCTION });
    const removal = createTenantNetworkRemoval({
      clientsFor: () => ({
        ...h.fakes,
        cloudformation: { ...h.fakes.cloudformation, deleteStack: async () => undefined },
      }),
      region: AWS_REGION,
      sleep: async () => undefined,
    });
    await expect(removal.requestDelete(AWS_ACCOUNT)).rejects.toBeInstanceOf(StackWaitTimeoutError);
  });
});

describe('after the removal', () => {
  async function removed() {
    const w = world();
    await w.port.deploy(release());
    await w.port.destroyApp({ appRef: APP });
    await w.removal.requestDelete(AWS_ACCOUNT);
    expect(w.status()).toBeNull();
    return w;
  }

  it('the next deploy of an app builds the network again and succeeds', async () => {
    const w = await removed();
    const handle = await w.port.deploy(release());
    expect(await w.port.describe(handle)).toMatchObject({ state: 'healthy' });
    expect(w.status()).toBe('CREATE_COMPLETE');
    expect(w.creates()).toBe(2);
  });

  it('an image push asked for before that deploy brings the network back first', async () => {
    const w = await removed();
    const from = w.cfn.calls.length;
    await w.port.ensurePushNamespace({ repositoryId: RID, kind: 'production' });
    expect(w.status()).toBe('CREATE_COMPLETE');
    const calls = w.cfn.calls.slice(from);
    expect(calls.indexOf(`createStack:${NETWORK_STACK_NAME}`)).toBeLessThan(
      calls.indexOf(`describeStack:motir-registry-${RID}`),
    );
  });

  it('a deploy that starts while the network is going waits for it, then creates it', async () => {
    const w = world();
    await w.port.ensureApp({ repositoryId: RID, environment: PRODUCTION });
    w.cfn.pollsToSettle = 4;
    await w.removal.requestDelete(AWS_ACCOUNT);
    w.cfn.pollsToSettle = 0;
    expect(w.status()).toBe('DELETE_IN_PROGRESS');
    const handle = await w.port.deploy(release());
    expect(await w.port.describe(handle)).toMatchObject({ state: 'healthy' });
    expect(w.status()).toBe('CREATE_COMPLETE');
    expect(w.creates()).toBe(2);
  });

  it('two that waited for the same delete share the one network the first creates', async () => {
    const w = await removed();
    await Promise.all([
      w.port.ensureApp({ repositoryId: RID, environment: PRODUCTION }),
      w.port.ensureApp({ repositoryId: 'cmrepo2', environment: PRODUCTION }),
    ]);
    expect(w.status()).toBe('CREATE_COMPLETE');
    // Both looked, both asked; the loser's refusal was not a failure.
    expect(w.creates()).toBe(3);
  });

  it('still fails a create refused for any other reason', async () => {
    const w = world();
    w.cfn.failAt('createStack', 1);
    await expect(
      createStackRunner(w.cfn, { sleep: async () => undefined }).applyStack({
        stackName: 'motir-x',
        template: '{}',
        parameters: {},
        tags: { 'motir:organization': AWS_ORG, 'motir:repository': RID },
      }),
    ).rejects.toBeInstanceOf(AwsTenantApiError);
  });
});

describe('a use of the network is announced before anything else is done to it', () => {
  it.each(['ensureApp', 'ensurePushNamespace', 'deploy'] as const)('%s', async (operation) => {
    const h = awsAdapterHarness();
    const seen: string[][] = [];
    const port = createAwsHostingDeployPort({
      ...h.deps,
      beginNetworkUse: async (organizationId) => {
        expect(organizationId).toBe(AWS_ORG);
        seen.push([...h.fakes.cloudformation.calls]);
      },
    });
    if (operation === 'ensureApp')
      await port.ensureApp({ repositoryId: RID, environment: PRODUCTION });
    else if (operation === 'ensurePushNamespace')
      await port.ensurePushNamespace({ repositoryId: RID, kind: 'preview' });
    else await port.deploy(release());
    expect(seen[0]).toEqual([]);
  });
});
