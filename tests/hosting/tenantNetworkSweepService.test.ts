import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AwsTenantApiError,
  createAwsHostingDeployPort,
  createFakeTenantClients,
  createTenantNetworkRemoval,
  type AwsHostingDeployPort,
  type TenantNetworkRemoval,
} from '@motir/orchestrator';
import {
  TENANT_ACCOUNT_HANDOVER_STATES,
  TENANT_NETWORK_IDLE_MS,
  networkWasMissing,
} from '@/lib/ciFleet/hostingTenantAccounts';
import { hostingTenantNetworkSweep } from '@/lib/jobs/definitions/hostingTenantNetworkSweep';
import * as awsHosting from '@/lib/orchestrator/awsHosting';
import { hostingTenantAccountRepository } from '@/lib/repositories/hostingTenantAccountRepository';
import { tenantAccountHandoverService } from '@/lib/services/tenantAccountHandoverService';
import {
  NETWORK_REMOVAL_CLAIM_MS,
  tenantNetworkSweepService,
} from '@/lib/services/tenantNetworkSweepService';
import { withSystemContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { JobTestEngine } from '../helpers/jobs';
import { createHandoverFakes, seedHandoverWorld } from '../helpers/tenantHandoverFixtures';

// THE IDLE TENANT NETWORK SWEEP (MOTIR-13738): the real service, repository and
// AWS adapter, over the fake tenant account and the real database. A deploy here
// is the adapter's own, wired to `beginUse` as `lib/orchestrator/awsHosting.ts`
// wires it.

const NETWORK = 'motir-network';
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const T0 = new Date('2026-12-01T00:00:00Z').getTime();
const PRODUCTION = { kind: 'production' } as const;
const DIGEST = `sha256:${'a'.repeat(64)}`;

let clock: number;
let seq = 0;
let errors: unknown[][];
const now = () => new Date(clock);

type Fakes = ReturnType<typeof createFakeTenantClients>;
let accounts: Map<string, Fakes>;

/** One organisation with its tenant account, and the adapter that deploys into it. */
interface Tenant {
  organizationId: string;
  accountId: string;
  id: string;
  fakes: Fakes;
  port: AwsHostingDeployPort;
  repositoryId: string;
}

async function tenant(state = 'ready'): Promise<Tenant> {
  seq += 1;
  const { id: organizationId } = await adminDb.organization.create({
    data: { name: `Idle ${seq}`, slug: `idle-network-${seq}-${Date.now()}` },
  });
  const accountId = String(500_000_000_000 + seq);
  const { id } = await adminDb.hostingTenantAccount.create({
    data: {
      organizationId,
      awsAccountId: accountId,
      state,
      region: 'us-east-1',
      createdAt: new Date(T0 + seq),
    },
  });
  const fakes = createFakeTenantClients({ accountId, region: 'us-east-1', now });
  fakes.cloudformation.pollsToSettle = 0;
  accounts.set(accountId, fakes);
  const port = createAwsHostingDeployPort({
    clientsFor: () => fakes,
    region: 'us-east-1',
    ensureTenantAccount: async () => ({ ready: true, accountId }),
    beginNetworkUse: (org) => tenantNetworkSweepService.beginUse(org, { now, sleep }),
    networkReady: (org) => tenantNetworkSweepService.networkReady(org, { now }),
    organizationOf: async () => organizationId,
    isCustomerRepository: async () => false,
    githubIdsOf: async () => ({ githubRepositoryId: '1', githubOwnerId: '2' }),
    forwarderPrincipalArn: 'arn:aws:iam::1:role/f',
    originSecretKey: 'k',
    now,
    sleep,
    pollMs: 1_000,
  });
  return { organizationId, accountId, id, fakes, port, repositoryId: `cmidle${seq}` };
}

const sleep = async (ms: number) => {
  clock += ms;
};

const deploy = (t: Tenant, pullRequest?: number) =>
  t.port.deploy({
    appRef: `mh-${t.repositoryId}${pullRequest ? `-pr${pullRequest}` : ''}`,
    environment: pullRequest ? { kind: 'preview', pullRequest } : PRODUCTION,
    artifact: { kind: 'image', ref: 'mh/x/production:sha', digest: DIGEST },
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
  });

const networkOf = (t: Tenant) => t.fakes.cloudformation.stacks.get(NETWORK)?.status ?? null;
const row = (t: Tenant) => adminDb.hostingTenantAccount.findUniqueOrThrow({ where: { id: t.id } });

const removal = () =>
  createTenantNetworkRemoval({
    clientsFor: ({ accountId }) => accounts.get(accountId)!,
    region: 'us-east-1',
    sleep,
  });

/** One pass; `aws` stands in for calls the test wants to interrupt. */
async function sweep(over: Partial<TenantNetworkRemoval> = {}) {
  return tenantNetworkSweepService.runSweep({
    now,
    sleep,
    aws: async () => ({ ...removal(), ...over }),
  });
}
/** One pass over the only account: what it did. */
const sweepOne = async (over?: Partial<TenantNetworkRemoval>) =>
  (await sweep(over)).accounts[0]?.outcome;

/** An account whose app came and went, swept once: its idle period runs. */
async function idleTenant(): Promise<Tenant> {
  const t = await tenant();
  await deploy(t);
  await t.port.destroyApp({ appRef: `mh-${t.repositoryId}` });
  expect((await sweep()).accounts.at(-1)?.outcome).toBe('idle');
  return t;
}

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.fleetGrowthPassLease.deleteMany({});
  accounts = new Map();
  clock = T0;
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args));
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await truncateAuthTables();
});

describe('an account that holds nothing', () => {
  it('keeps its network for the idle period, then loses it, and keeps its registry', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS - 1;
    expect(await sweepOne()).toBe('idle');
    expect(networkOf(t)).toBe('CREATE_COMPLETE');

    clock += 1;
    expect(await sweep()).toEqual({
      ran: true,
      accounts: [{ organizationId: t.organizationId, outcome: 'removal_requested' }],
      failures: 0,
    });
    expect(networkOf(t)).toBeNull();
    expect([...t.fakes.cloudformation.stacks.keys()]).toEqual([`motir-registry-${t.repositoryId}`]);
    expect(t.fakes.cloudformation.calls.filter((c) => c.startsWith('deleteStack'))).not.toContain(
      `deleteStack:motir-registry-${t.repositoryId}`,
    );
    expect((await row(t)).networkRemovalUntil).toBeNull();
    expect(errors).toEqual([]);

    clock += HOUR;
    expect(await sweepOne()).toBe('no_network');
  });

  it('is 7 days, in one place', () => {
    expect(TENANT_NETWORK_IDLE_MS).toBe(7 * DAY);
  });

  it('asks once and leaves a delete that is still running alone', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    t.fakes.cloudformation.pollsToSettle = 3;
    expect(await sweepOne()).toBe('removal_requested');
    clock += HOUR;
    expect(await sweepOne()).toBe('busy');
    expect(t.fakes.cloudformation.calls.filter((c) => c === `deleteStack:${NETWORK}`)).toHaveLength(
      1,
    );
  });
});

describe('an account in use', () => {
  it.each([
    ['a production app and its database', undefined],
    ['a preview alone', 4],
  ])('%s keeps the network, however long', async (_what, pullRequest) => {
    const t = await tenant();
    await deploy(t, pullRequest);
    for (let day = 0; day < 20; day += 1) {
      expect(await sweepOne()).toBe('in_use');
      clock += DAY;
    }
    expect(networkOf(t)).toBe('CREATE_COMPLETE');
    expect((await row(t)).networkIdleSince).toBeNull();
  });

  it('a database left with no release still holds it', async () => {
    const t = await tenant();
    await deploy(t);
    await t.fakes.cloudformation.deleteStack(`motir-release-mh-${t.repositoryId}`);
    await t.fakes.cloudformation.describeStack(`motir-release-mh-${t.repositoryId}`);
    expect(await sweepOne()).toBe('in_use');
  });

  it('counts the idle period from when the last one went, not from an earlier one', async () => {
    const t = await idleTenant();
    clock += 6 * DAY;
    // An app that is there when a pass looks.
    await deploy(t);
    expect(await sweepOne()).toBe('in_use');
    await t.port.destroyApp({ appRef: `mh-${t.repositoryId}` });
    clock += HOUR;
    expect(await sweepOne()).toBe('idle');
    clock += 6 * DAY;
    // And one that came and went between two passes.
    await deploy(t);
    await t.port.destroyApp({ appRef: `mh-${t.repositoryId}` });
    clock += 2 * DAY;
    expect(await sweepOne()).toBe('idle');
    clock += TENANT_NETWORK_IDLE_MS - 1;
    expect(await sweepOne()).toBe('idle');
    clock += 1;
    expect(await sweepOne()).toBe('removal_requested');
    expect(networkOf(t)).toBeNull();
  });
});

describe('an account that is leaving, or not there yet', () => {
  it.each([...TENANT_ACCOUNT_HANDOVER_STATES, 'bootstrapping'])(
    '%s: no call reaches it',
    async (state) => {
      const t = await idleTenant();
      clock += 2 * TENANT_NETWORK_IDLE_MS;
      await adminDb.hostingTenantAccount.update({ where: { id: t.id }, data: { state } });
      const calls = t.fakes.cloudformation.calls.length;
      expect((await sweep()).accounts).toEqual([]);
      expect(t.fakes.cloudformation.calls).toHaveLength(calls);
      expect(networkOf(t)).toBe('CREATE_COMPLETE');
    },
  );

  it('a handover that starts while a pass is reading the account keeps the network', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    const outcome = await sweepOne({
      read: async (accountId) => {
        const reading = await removal().read(accountId);
        await adminDb.hostingTenantAccount.update({
          where: { id: t.id },
          data: { state: 'handing_over' },
        });
        return reading;
      },
    });
    expect(outcome).toBe('skipped');
    expect(networkOf(t)).toBe('CREATE_COMPLETE');
  });

  it('a handover’s start ends the idle period before the account leaves ready', async () => {
    const world = await seedHandoverWorld();
    await adminDb.hostingTenantAccount.update({
      where: { id: world.tenantAccountId },
      data: { networkIdleSince: new Date(T0) },
    });
    await tenantAccountHandoverService.start(
      world.organizationId,
      { ownerEmail: 'owner@acme.example', githubOwner: 'acme' },
      world.fx.ownerId,
      createHandoverFakes(world).deps,
    );
    expect(
      await adminDb.hostingTenantAccount.findUniqueOrThrow({
        where: { id: world.tenantAccountId },
      }),
    ).toMatchObject({ state: 'handing_over', networkIdleSince: null, networkRemovalUntil: null });
  });

  it('an account with no AWS id yet is passed over', async () => {
    const t = await tenant();
    await adminDb.hostingTenantAccount.update({
      where: { id: t.id },
      data: { awsAccountId: null },
    });
    expect((await sweep()).accounts).toEqual([]);
  });
});

describe('when the network was missing (MOTIR-13742, MOTIR-13775)', () => {
  it('runs from the removal to the next ensure, and is kept until the next removal', async () => {
    const t = await idleTenant();
    expect(await row(t)).toMatchObject({
      networkMissingSince: null,
      networkReadyAt: expect.any(Date),
    });
    clock += TENANT_NETWORK_IDLE_MS;
    const removedAt = now();
    await sweep();
    expect(await row(t)).toMatchObject({ networkMissingSince: removedAt, networkReadyAt: null });

    clock += DAY;
    await deploy(t);
    const back = await row(t);
    expect(back.networkMissingSince).toEqual(removedAt);
    expect(back.networkReadyAt!.getTime()).toBeGreaterThanOrEqual(removedAt.getTime() + DAY);
    clock += HOUR;
    await deploy(t);
    expect((await row(t)).networkReadyAt).toEqual(back.networkReadyAt);

    await t.port.destroyApp({ appRef: `mh-${t.repositoryId}` });
    await sweep();
    clock += TENANT_NETWORK_IDLE_MS;
    await sweep();
    expect(await row(t)).toMatchObject({ networkMissingSince: now(), networkReadyAt: null });
  });

  it('covers a removal whose request failed, since it may still have landed', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    const at = now();
    await sweepOne({ requestDelete: async () => Promise.reject(new Error('timed out')) });
    expect(await row(t)).toMatchObject({ networkMissingSince: at, networkReadyAt: null });
  });

  it.each([
    ['no account', null, 0, false],
    ['a network never seen missing', { missing: null, ready: null }, 0, false],
    ['a network not back yet', { missing: 0, ready: null }, 9_000, true],
    ['a start before it came back', { missing: 0, ready: 5_400 }, 4_000, true],
    ['a start in the second it came back', { missing: 0, ready: 5_400 }, 5_000, false],
    ['a start after it came back', { missing: 0, ready: 5_400 }, 6_000, false],
    ['a start at no known time, once it is back', { missing: 0, ready: 5_400 }, null, false],
  ] as const)('%s', (_what, account, startedAt, missing) => {
    const at = (ms: number | null) => (ms === null ? null : new Date(T0 + ms));
    expect(
      networkWasMissing(
        account && {
          networkMissingSince: at(account.missing),
          networkReadyAt: at(account.ready),
        },
        at(startedAt),
      ),
    ).toBe(missing);
  });

  it('runs from the pass that finds a ready account never had one, to its first deploy', async () => {
    const t = await tenant();
    const seenAt = now();
    expect(await sweepOne()).toBe('no_network');
    expect(await row(t)).toMatchObject({ networkMissingSince: seenAt, networkReadyAt: null });
    clock += HOUR;
    expect(await sweepOne()).toBe('no_network');
    expect((await row(t)).networkMissingSince).toEqual(seenAt);

    await deploy(t);
    const built = await row(t);
    expect(built.networkReadyAt).toEqual(expect.any(Date));
    expect(networkWasMissing(built, now())).toBe(false);
  });

  it('is not marked by a pass that read the account before a deploy built the network', async () => {
    const t = await tenant();
    const outcome = await sweepOne({
      read: async (accountId) => {
        const reading = await removal().read(accountId);
        await deploy(t);
        return reading;
      },
    });
    expect(outcome).toBe('no_network');
    expect(networkOf(t)).toBe('CREATE_COMPLETE');
    const after = await row(t);
    expect(after.networkMissingSince).toBeNull();
    expect(networkWasMissing(after, new Date(T0))).toBe(false);
  });

  it('is not marked while the network stands, in use or idle', async () => {
    const t = await idleTenant();
    await adminDb.hostingTenantAccount.update({
      where: { id: t.id },
      data: { networkReadyAt: null },
    });
    expect(await sweepOne()).toBe('idle');
    expect((await row(t)).networkMissingSince).toBeNull();
    await deploy(t);
    expect(await sweepOne()).toBe('in_use');
    expect((await row(t)).networkMissingSince).toBeNull();
  });
});

describe('a deploy after the removal, and during it', () => {
  it('builds the network again, and the account is in use', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    await sweep();
    expect(networkOf(t)).toBeNull();
    await t.port.ensurePushNamespace({ repositoryId: t.repositoryId, kind: 'production' });
    expect(networkOf(t)).toBe('CREATE_COMPLETE');
    await deploy(t);
    clock += HOUR;
    expect(await sweepOne()).toBe('in_use');
    expect((await row(t)).networkIdleSince).toBeNull();
  });

  it('one that began before the claim keeps the network', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    const outcome = await sweepOne({
      read: async (accountId) => {
        const reading = await removal().read(accountId);
        await tenantNetworkSweepService.beginUse(t.organizationId, { now, sleep });
        return reading;
      },
    });
    expect(outcome).toBe('skipped');
    expect(t.fakes.cloudformation.calls).not.toContain(`deleteStack:${NETWORK}`);
  });

  it('one that begins while the delete is being asked for waits, then builds the network', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    let waits = 0;
    let deploying: Promise<unknown> | null = null;
    let asked!: () => void;
    const waited = new Promise<void>((resolve) => (asked = resolve));
    const port = createAwsHostingDeployPort({
      clientsFor: () => t.fakes,
      region: 'us-east-1',
      ensureTenantAccount: async () => ({ ready: true, accountId: t.accountId }),
      beginNetworkUse: (org) =>
        tenantNetworkSweepService.beginUse(org, {
          now,
          sleep: async () => {
            waits += 1;
            // Nothing of the network was touched while the claim stands.
            if (waits === 1) expect(networkOf(t)).toBe('CREATE_COMPLETE');
            asked();
            await new Promise((resolve) => setTimeout(resolve, 20));
          },
        }),
      networkReady: (org) => tenantNetworkSweepService.networkReady(org, { now }),
      organizationOf: async () => t.organizationId,
      isCustomerRepository: async () => false,
      githubIdsOf: async () => ({ githubRepositoryId: '1', githubOwnerId: '2' }),
      forwarderPrincipalArn: 'arn:aws:iam::1:role/f',
      originSecretKey: 'k',
      now,
      sleep,
      pollMs: 1_000,
    });
    const outcome = await sweepOne({
      requestDelete: async (accountId) => {
        deploying = port.ensureApp({ repositoryId: t.repositoryId, environment: PRODUCTION });
        await waited;
        return removal().requestDelete(accountId);
      },
    });
    expect(outcome).toBe('removal_requested');
    await deploying;
    expect(waits).toBeGreaterThan(0);
    expect(networkOf(t)).toBe('CREATE_COMPLETE');
    expect(t.fakes.cloudformation.calls.filter((c) => c === `createStack:${NETWORK}`)).toHaveLength(
      2,
    );
    expect(await row(t)).toMatchObject({ networkIdleSince: null, networkRemovalUntil: null });
  });

  it('waits out the claim of a pass that died, and no longer', async () => {
    const t = await idleTenant();
    await adminDb.hostingTenantAccount.update({
      where: { id: t.id },
      data: { networkRemovalUntil: new Date(clock + NETWORK_REMOVAL_CLAIM_MS) },
    });
    const from = clock;
    await tenantNetworkSweepService.beginUse(t.organizationId, { now, sleep });
    expect(clock - from).toBe(NETWORK_REMOVAL_CLAIM_MS);
    expect((await row(t)).networkRemovalUntil).toBeNull();
  });

  it('waits on the wall clock by default', async () => {
    const t = await tenant();
    await adminDb.hostingTenantAccount.update({
      where: { id: t.id },
      data: { networkRemovalUntil: new Date(Date.now() + 1_000) },
    });
    await tenantNetworkSweepService.beginUse(t.organizationId);
    expect((await row(t)).networkRemovalUntil).toBeNull();
  });

  it('writes nothing for an account with no idle period, and nothing for no account', async () => {
    const t = await tenant();
    const before = await row(t);
    const write = vi.spyOn(hostingTenantAccountRepository, 'beginNetworkUseInTx');
    await tenantNetworkSweepService.beginUse(t.organizationId);
    await tenantNetworkSweepService.beginUse('cm-no-account');
    expect(write).not.toHaveBeenCalled();
    expect(await row(t)).toEqual(before);
  });

  it('of two claims on one account, one is taken', async () => {
    const t = await idleTenant();
    const claim = (until: number) =>
      withSystemContext((tx) =>
        hostingTenantAccountRepository.claimNetworkRemovalInTx(
          t.id,
          { now: now(), idleBefore: now(), until: new Date(clock + until) },
          tx,
        ),
      );
    expect((await Promise.all([claim(1_000), claim(2_000)])).filter(Boolean)).toHaveLength(1);
  });
});

describe('a delete that fails', () => {
  it('is logged with the account and what is left, and the next pass asks again', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    t.fakes.cloudformation.pollsToSettle = 1;
    t.fakes.cloudformation.failNextDelete(NETWORK, ['Vpc', 'NatGateway']);
    // The pass that asks sees only that the delete has begun.
    expect(await sweepOne()).toBe('removal_requested');
    expect(errors).toEqual([]);
    clock += HOUR;
    await t.fakes.cloudformation.describeStack(NETWORK);
    expect(networkOf(t)).toBe('DELETE_FAILED');

    expect(await sweepOne()).toBe('removal_requested');
    expect(errors).toEqual([
      [
        expect.stringContaining('could not be deleted'),
        {
          organizationId: t.organizationId,
          awsAccountId: t.accountId,
          status: 'DELETE_FAILED',
          leftBehind: ['Vpc', 'NatGateway'],
        },
      ],
    ]);
    await t.fakes.cloudformation.describeStack(NETWORK);
    expect(networkOf(t)).toBeNull();
  });

  it('is a failure of the pass that sees it at once', async () => {
    const t = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    t.fakes.cloudformation.failNextDelete(NETWORK, ['Vpc']);
    expect(await sweep()).toMatchObject({ accounts: [{ outcome: 'failed' }], failures: 1 });
    expect(errors[0]?.[1]).toMatchObject({ awsAccountId: t.accountId, leftBehind: ['Vpc'] });
  });

  it('one account’s failure does not stop the others, and holds its claim', async () => {
    const first = await idleTenant();
    const second = await idleTenant();
    const third = await idleTenant();
    clock += TENANT_NETWORK_IDLE_MS;
    first.fakes.cloudformation.failAt('listStacks', 1);
    second.fakes.cloudformation.failAt('deleteStack', 1);
    expect(await sweep()).toEqual({
      ran: true,
      accounts: [
        { organizationId: first.organizationId, outcome: 'failed' },
        { organizationId: second.organizationId, outcome: 'failed' },
        { organizationId: third.organizationId, outcome: 'removal_requested' },
      ],
      failures: 2,
    });
    expect(errors.map((e) => e[1])).toEqual(
      [first, second].map((t) => ({
        organizationId: t.organizationId,
        awsAccountId: t.accountId,
        error: 'AwsTenantApiError',
        code: 'InjectedFault',
      })),
    );
    // The request may have landed, so a deploy still waits its claim out.
    expect((await row(second)).networkRemovalUntil).not.toBeNull();
    clock += HOUR;
    expect((await sweep()).accounts.map((a) => a.outcome)).toEqual([
      'removal_requested',
      'removal_requested',
      'no_network',
    ]);
  });

  it('logs a failure that is no Error by that alone', async () => {
    await idleTenant();
    await sweep({
      read: async () => {
        throw 'nope';
      },
    });
    expect(errors[0]?.[1]).toMatchObject({ error: 'UnknownError', code: null });
    await sweep({
      read: async () => {
        throw new AwsTenantApiError('cloudformation', 'Throttling', 400);
      },
    });
    expect(errors[1]?.[1]).toMatchObject({ code: 'Throttling' });
  });
});

describe('the pass', () => {
  it('runs one at a time', async () => {
    await idleTenant();
    let inner: unknown;
    await sweep({
      read: async (accountId) => {
        inner = await sweep();
        return removal().read(accountId);
      },
    });
    expect(inner).toEqual({ ran: false, accounts: [], failures: 0 });
  });

  it('builds the AWS reach only for an account to look at, from the configuration', async () => {
    const configured = vi
      .spyOn(awsHosting, 'createConfiguredTenantNetworkRemoval')
      .mockImplementation(removal);
    expect(await tenantNetworkSweepService.runSweep()).toMatchObject({ ran: true, accounts: [] });
    expect(configured).not.toHaveBeenCalled();
    await tenant();
    await tenant();
    expect((await tenantNetworkSweepService.runSweep()).accounts.map((a) => a.outcome)).toEqual([
      'no_network',
      'no_network',
    ]);
    expect(configured).toHaveBeenCalledTimes(1);
  });

  it('is what the job runs', async () => {
    const outcome = await new JobTestEngine({
      function: hostingTenantNetworkSweep,
      events: [{ name: 'system.hosting-tenant-network-sweep', data: {} }],
    }).execute();
    expect(outcome.result).toEqual({ ran: true, accounts: [], failures: 0 });
  });

  it('is scheduled hourly, catching up only the latest, with no retry', () => {
    expect(hostingTenantNetworkSweep).toMatchObject({
      id: 'system.hosting-tenant-network-sweep',
      cron: '50 * * * *',
      catchUp: 'latest',
      retryPolicy: 'none',
    });
  });
});
