import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CustomerRepositoryRefusedError,
  GithubRepositoryIdsMissingError,
  HostingAppNameInvalidError,
  IdlePolicyUnsupportedError,
  LOG_GROUP_MISSING,
  LogsUnavailableError,
  NoPreviousReleaseError,
  OrchestratorApiError,
  RegistryNotReadyError,
  ReleaseArtifactUnsupportedError,
  ReleaseImageNotFoundError,
  ReleaseNotFoundError,
  ReleaseShapeRequiredError,
  RuntimeHealthUnavailableError,
  TENANT_ACCOUNT_NOT_READY,
  TenantRoleUnavailableError,
  awsReleaseId,
  containerRuntimeHealth,
  createAwsHostingDeployPort,
  createFakeTenantClients,
  deriveOriginSecret,
  fakeGeneratedPassword,
  fakeImageDigest,
  hostingAppNames,
  originCredentialOf,
  parseAwsAppRef,
  portReleaseId,
  shapeOfProviderRef,
  shapeOfReleaseStack,
  type AwsHostingDeps,
  type AwsHostingLogLine,
  type DeployReleaseInput,
  type HostingEnvironment,
  type ReleaseHandle,
  type ReleaseShape,
  type TenantEcsService,
  type TenantEcsTask,
} from '../src/index';

// THE AWS ADAPTER on the deploy port (MOTIR-10010), over the seam's fakes: the
// tenant account's CloudFormation, Lambda, ECS, ELB, SSM, Secrets Manager and
// Data API in memory, each able to fail at the Nth call, and the motir-core
// lookups as plain functions. Every client the adapter uses comes through the
// recorded `clientsFor`, so "no AWS call" is "clientsFor was never called".

const ORG = 'cmorg1';
const RID = 'cmrepo1';
const CUSTOMER = 'cmcustomer1';
const ACCOUNT = '210987654321';
const REGION = 'us-east-1';
const KEY = 'origin-key-do-not-leak';
const SECRET_VALUE = 'sk_live_adapter_do_not_leak';
const FORWARDER = 'arn:aws:iam::576360162297:role/motir-hosting-forwarder';
const PRODUCTION: HostingEnvironment = { kind: 'production' };
const PREVIEW: HostingEnvironment = { kind: 'preview', pullRequest: 4 };
const APP = 'mh-cmrepo1';
const PREVIEW_APP = 'mh-cmrepo1-pr4';
const T0 = new Date('2026-10-01T00:00:00Z');
const GITHUB = { githubRepositoryId: '7001', githubOwnerId: '9002' };

function harness(options: { ready?: boolean } = {}) {
  const clock = { t: T0.getTime() };
  const now = () => new Date(clock.t);
  const clients = createFakeTenantClients({ accountId: ACCOUNT, region: REGION, now });
  clients.cloudformation.pollsToSettle = 0;
  const state = { ready: options.ready ?? true };
  const clientsFor: Array<{ accountId: string; region: string }> = [];
  const accountAsks: string[] = [];
  const networkUses: string[] = [];
  const networkReadies: unknown[] = [];
  const organizationAsks: string[] = [];
  const logs: AwsHostingLogLine[] = [];
  const deps: AwsHostingDeps = {
    clientsFor: (target) => {
      clientsFor.push(target);
      return clients;
    },
    region: REGION,
    ensureTenantAccount: async (organizationId) => {
      accountAsks.push(organizationId);
      return state.ready ? { ready: true, accountId: ACCOUNT } : { ready: false, accountId: null };
    },
    beginNetworkUse: async (organizationId) => {
      networkUses.push(organizationId);
    },
    networkReady: async (organizationId) => {
      networkReadies.push([
        organizationId,
        clients.cloudformation.stacks.get('motir-network')?.status,
      ]);
    },
    organizationOf: async (repositoryId) => {
      organizationAsks.push(repositoryId);
      return ORG;
    },
    isCustomerRepository: async (repositoryId) => repositoryId === CUSTOMER,
    githubIdsOf: async () => GITHUB,
    forwarderPrincipalArn: FORWARDER,
    originSecretKey: KEY,
    now,
    sleep: async (ms) => {
      clock.t += ms;
    },
    pollMs: 5_000,
    timeoutMs: 600_000,
    log: (line) => logs.push(line),
  };
  const port = createAwsHostingDeployPort(deps);
  const advance = (seconds: number) => {
    clock.t += seconds * 1000;
  };
  return {
    port,
    deps,
    clients,
    state,
    clientsFor,
    accountAsks,
    networkUses,
    networkReadies,
    organizationAsks,
    logs,
    advance,
  };
}
type Harness = ReturnType<typeof harness>;

function release(
  shape: ReleaseShape | undefined,
  overrides: Partial<DeployReleaseInput> = {},
): DeployReleaseInput {
  return {
    appRef: APP,
    environment: PRODUCTION,
    artifact: { kind: 'image', ref: 'release-1', digest: 'sha256:aaa' },
    runtime: {
      port: 3000,
      healthCheck: { path: '/healthz' },
      startCommand: 'node server.js',
      database: { kind: 'postgres' },
    },
    env: [
      { name: 'NODE_ENV', value: 'production', secret: false },
      { name: 'STRIPE_KEY', value: SECRET_VALUE, secret: true },
    ],
    size: 'medium',
    idle: shape === 'function' ? { mode: 'suspend', idleSeconds: 300 } : { mode: 'always_on' },
    ...(shape ? { shape } : {}),
    ...overrides,
  };
}

const releaseStack = (appRef = APP) => `motir-release-${appRef}`;
const stackNames = (h: Harness) => [...h.clients.cloudformation.stacks.keys()].sort();
const creates = (h: Harness) =>
  h.clients.cloudformation.calls.filter((c) => c.startsWith('createStack:'));
const writes = (h: Harness) =>
  h.clients.cloudformation.calls.filter((c) => /^(createStack|updateStack):/.test(c));

/** Everything a caller or an operator could see of the adapter's work. */
function expectNoSecret(h: Harness, ...values: unknown[]) {
  const forbidden = [
    SECRET_VALUE,
    KEY,
    ...[...h.clients.secretsManager.values.keys()].map(fakeGeneratedPassword),
    'postgresql://',
  ];
  const text = JSON.stringify([...values, h.logs]);
  for (const secret of forbidden) expect(text).not.toContain(secret);
}

describe.each<ReleaseShape>(['function', 'container'])('the %s shape', (shape) => {
  it('deploys network, registry, database then the release, and describes it healthy', async () => {
    const h = harness();
    const handle = await h.port.deploy(release(shape));

    expect(creates(h)).toEqual([
      'createStack:motir-network',
      'createStack:motir-registry-cmrepo1',
      'createStack:motir-database-cmrepo1',
      `createStack:${releaseStack()}`,
    ]);
    const parameters = h.clients.cloudformation.stacks.get(releaseStack())!.parameters;
    expect(parameters['ImageUri']).toBe(
      `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/mh/cmrepo1/production@sha256:aaa`,
    );
    expect(parameters['DatabaseSecretArn']).toContain('motir/cmrepo1/production/database');
    expect(shapeOfReleaseStack(parameters)).toBe(shape);
    expect(handle).toEqual({
      target: 'aws',
      appRef: APP,
      environment: PRODUCTION,
      releaseId: awsReleaseId(APP, 1),
      providerRef: `${shape}:${releaseStack()}`,
    });

    const description = await h.port.describe(handle);
    expect(description).toMatchObject({
      state: 'healthy',
      releaseId: handle.releaseId,
      previousReleaseId: null,
      originCredential: 'origin_secret',
    });
    expect(description.upstreamAddress).toMatch(/^https?:\/\//);
    expect(h.clientsFor.every((c) => c.accountId === ACCOUNT && c.region === REGION)).toBe(true);
    expect(h.organizationAsks.every((r) => r === RID)).toBe(true);
    expectNoSecret(h, handle, description);
  });

  it('rolls a second release back to the first with no stack apply', async () => {
    const h = harness();
    const first = await h.port.deploy(release(shape));
    const second = await h.port.deploy(
      release(shape, { artifact: { kind: 'image', ref: 'release-2', digest: 'sha256:bbb' } }),
    );
    expect(second.releaseId).toBe(awsReleaseId(APP, 2));
    expect(await h.port.describe(second)).toMatchObject({
      releaseId: second.releaseId,
      previousReleaseId: first.releaseId,
    });

    const writesBefore = writes(h).length;
    const rolled = await h.port.rollback({ appRef: APP, environment: PRODUCTION });
    expect(rolled.releaseId).toBe(first.releaseId);
    expect(writes(h)).toHaveLength(writesBefore);
    expect(await h.port.describe(second)).toMatchObject({
      state: 'healthy',
      releaseId: first.releaseId,
    });
  });

  it('holds the release while the account is not ready, and completes it as the same one', async () => {
    const h = harness({ ready: false });
    const held = await h.port.deploy(release(shape));

    expect(held.releaseId).toBe(awsReleaseId(APP, 1));
    expect(await h.port.describe(held)).toEqual({
      state: 'waiting_for_account',
      releaseId: held.releaseId,
      previousReleaseId: null,
      upstreamAddress: null,
      originCredential: 'origin_secret',
    });
    expect(h.accountAsks).toEqual([ORG, ORG]);
    expect(h.clientsFor).toEqual([]);
    expect(h.clients.cloudformation.calls).toEqual([]);
    expect(await h.port.listReleases({ appRef: APP })).toEqual([]);
    expect(await h.port.usageSince(held, T0)).toMatchObject({ runningSeconds: 0 });
    expect(await h.port.destroy(held, 'operator')).toMatchObject({ runningSeconds: 0 });
    expect(await h.port.destroyApp({ appRef: APP })).toEqual([]);
    expect(h.clientsFor).toEqual([]);

    h.state.ready = true;
    const done = await h.port.deploy(release(shape));
    expect(done.releaseId).toBe(held.releaseId);
    const description = await h.port.describe(held);
    expect(description.state).toBe('healthy');
    expect(description.upstreamAddress).not.toBeNull();
  });

  it('reaches one of each stack and the same release on a repeat', async () => {
    const h = harness();
    const first = await h.port.deploy(release(shape));
    const again = await h.port.deploy(release(shape));
    expect(again.releaseId).toBe(first.releaseId);
    expect(stackNames(h)).toEqual([
      'motir-database-cmrepo1',
      'motir-network',
      'motir-registry-cmrepo1',
      releaseStack(),
    ]);
  });

  it.each([
    ['network', 1],
    ['registry', 2],
    ['database', 3],
    ['release', 4],
  ])('resumes after a failure at the %s step', async (_, n) => {
    const clean = harness();
    const expected = await clean.port.deploy(release(shape));

    const h = harness();
    h.clients.cloudformation.failAt('createStack', n);
    await expect(h.port.deploy(release(shape))).rejects.toThrow();
    const resumed = await h.port.deploy(release(shape));

    expect(resumed.releaseId).toBe(expected.releaseId);
    expect(stackNames(h)).toEqual(stackNames(clean));
    expect((await h.port.describe(resumed)).state).toBe('healthy');
  });

  it('reports usage, lists the release, and destroys it with its compute usage', async () => {
    const h = harness();
    const handle = await h.port.deploy(release(shape));
    h.clients.cloudwatch.durationSums.set(APP, 100_000);
    h.advance(3_600);

    const usage = await h.port.usageSince(handle, T0);
    expect(usage).toMatchObject({ target: 'aws', appRef: APP, releaseId: handle.releaseId });
    expect(usage.compute?.unit).toBe(shape === 'function' ? 'lambda' : 'fargate');
    expect(await h.port.listReleases({ appRef: APP })).toEqual([
      { handle: { ...handle }, state: 'healthy' },
    ]);
    expect(await h.port.listReleases({ appRef: 'mh-cmother1' })).toEqual([]);

    const destroyed = await h.port.destroy(handle, 'retired');
    expect(destroyed.compute?.unit).toBe(shape === 'function' ? 'lambda' : 'fargate');
    expect(destroyed.runningSeconds).toBeGreaterThan(0);
    expect(h.clients.cloudformation.stacks.has(releaseStack())).toBe(false);
    expect(await h.port.describe(handle)).toMatchObject({ state: 'destroyed', releaseId: null });
    expect(await h.port.destroy(handle, 'retired')).toMatchObject({ releaseId: handle.releaseId });
    expectNoSecret(h, usage, destroyed);
  });

  it("drops a preview's database at its destroy", async () => {
    const h = harness();
    const handle = await h.port.deploy(
      release(shape, { appRef: PREVIEW_APP, environment: PREVIEW }),
    );
    expect(h.clients.cloudformation.stacks.has('motir-database-cmrepo1-pr4')).toBe(true);
    expect(h.clients.rdsData.databases.has('app_pr4')).toBe(true);

    await h.port.destroy(handle, 'pull_request_closed');

    expect(h.clients.cloudformation.stacks.has(releaseStack(PREVIEW_APP))).toBe(false);
    expect(h.clients.cloudformation.stacks.has('motir-database-cmrepo1-pr4')).toBe(false);
    expect(h.clients.rdsData.databases.has('app_pr4')).toBe(false);
    expect(h.clients.cloudformation.stacks.has('motir-database-cmrepo1')).toBe(true);
  });

  it("removes the app's release and database stacks, and succeeds once they are gone", async () => {
    const h = harness();
    const handle = await h.port.deploy(release(shape));
    h.advance(60);

    const usages = await h.port.destroyApp({ appRef: APP });

    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({ appRef: APP, releaseId: handle.releaseId });
    expect(stackNames(h)).toEqual(['motir-network', 'motir-registry-cmrepo1']);
    expect(await h.port.destroyApp({ appRef: APP })).toEqual([]);
  });
});

// A RELEASE BY TAG IS DEPLOYED BY THE DIGEST THE TAG NAMES NOW (MOTIR-12784). A
// tag string is the same parameter however often it is re-pushed, so deployed by
// tag a rebuilt image published no version and registered no task definition,
// and the old image kept serving under a healthy deploy.
const byTag = (shape: ReleaseShape, tag: string, overrides: Partial<DeployReleaseInput> = {}) =>
  release(shape, {
    artifact: { kind: 'image', ref: `mh/cmrepo1/production:${tag}` },
    ...overrides,
  });

describe.each<ReleaseShape>(['function', 'container'])('a %s release by tag', (shape) => {
  it('runs the digest the tag names, and a re-pushed tag is a new release', async () => {
    const h = harness();
    const repository = 'mh/cmrepo1/production';
    const firstDigest = h.clients.ecr.push(repository, 'release-1');
    const first = await h.port.deploy(byTag(shape, 'release-1'));
    const imageUri = () =>
      h.clients.cloudformation.stacks.get(releaseStack())!.parameters['ImageUri'];
    expect(imageUri()).toBe(
      `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${repository}@${firstDigest}`,
    );
    expect(h.clients.ecr.calls).toEqual([`imageDigest:${repository}:release-1`]);

    // The same tag, unchanged, is the same release.
    expect((await h.port.deploy(byTag(shape, 'release-1'))).releaseId).toBe(first.releaseId);

    // Rebuilt and pushed to the same tag: the next deploy takes it.
    const rebuilt = h.clients.ecr.push(repository, 'release-1');
    expect(rebuilt).not.toBe(firstDigest);
    const second = await h.port.deploy(byTag(shape, 'release-1'));
    expect(second.releaseId).toBe(awsReleaseId(APP, 2));
    expect(imageUri()).toBe(`${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${repository}@${rebuilt}`);
    expect(await h.port.describe(second)).toMatchObject({
      state: 'healthy',
      releaseId: second.releaseId,
      previousReleaseId: first.releaseId,
    });
  });

  it('refuses a tag that names no image, before any release stack, naming the tag', async () => {
    const h = harness();
    h.clients.ecr.removeImage('mh/cmrepo1/production', 'release-9');
    const refusal = await h.port.deploy(byTag(shape, 'release-9')).catch((e: unknown) => e);

    expect(refusal).toBeInstanceOf(ReleaseImageNotFoundError);
    expect(refusal).toMatchObject({
      code: 'HOSTING_RELEASE_IMAGE_NOT_FOUND',
      target: 'aws',
      repository: 'mh/cmrepo1/production',
      tag: 'release-9',
    });
    expect(h.clients.cloudformation.stacks.has(releaseStack())).toBe(false);
    expect(h.clients.cloudformation.stacks.has('motir-database-cmrepo1')).toBe(false);
  });

  it("reads a preview's tag from the preview repository", async () => {
    const h = harness();
    const digest = h.clients.ecr.push('mh/cmrepo1/preview', 'pr-4');
    await h.port.deploy(byTag(shape, 'pr-4', { appRef: PREVIEW_APP, environment: PREVIEW }));
    expect(
      h.clients.cloudformation.stacks.get(releaseStack(PREVIEW_APP))!.parameters['ImageUri'],
    ).toBe(`${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/mh/cmrepo1/preview@${digest}`);
    expect(h.clients.ecr.calls).toEqual(['imageDigest:mh/cmrepo1/preview:pr-4']);
  });
});

describe('a release by digest', () => {
  it('runs the digest it names without reading the registry', async () => {
    const h = harness();
    await h.port.deploy(release('function'));
    expect(h.clients.ecr.calls).toEqual([]);
  });

  it('passes a registry read that fails through, deploying nothing', async () => {
    const h = harness();
    h.clients.ecr.failAt('imageDigest', 1);
    await expect(h.port.deploy(byTag('function', 'release-1'))).rejects.toMatchObject({
      awsCode: 'InjectedFault',
    });
    expect(h.clients.cloudformation.stacks.has(releaseStack())).toBe(false);
  });
});

describe('refusals before any work', () => {
  it('refuses a release with no shape before the account is asked for', async () => {
    const h = harness();
    await expect(h.port.deploy(release(undefined))).rejects.toMatchObject({
      constructor: ReleaseShapeRequiredError,
      code: 'HOSTING_SHAPE_REQUIRED',
    });
    expect(h.accountAsks).toEqual([]);
    expect(h.clientsFor).toEqual([]);
    expect(h.clients.cloudformation.stacks.size).toBe(0);
  });

  it('refuses a customer repository in ensureApp and deploy, before the account', async () => {
    const h = harness();
    const refused = (promise: Promise<unknown>) =>
      expect(promise).rejects.toMatchObject({
        constructor: CustomerRepositoryRefusedError,
        code: 'HOSTING_CUSTOMER_REPOSITORY_REFUSED',
        repositoryId: CUSTOMER,
      });
    await refused(h.port.ensureApp({ repositoryId: CUSTOMER, environment: PRODUCTION }));
    await refused(h.port.deploy(release('function', { appRef: `mh-${CUSTOMER}` })));
    await refused(h.port.mintDeployCredential({ pushNamespace: `mh/${CUSTOMER}/production` }));
    expect(h.accountAsks).toEqual([]);
    expect(h.clientsFor).toEqual([]);
  });

  it('refuses a suspended container through the container module, with no release stack', async () => {
    const h = harness();
    await expect(
      h.port.deploy(release('container', { idle: { mode: 'suspend', idleSeconds: 60 } })),
    ).rejects.toBeInstanceOf(IdlePolicyUnsupportedError);
    expect(h.clients.cloudformation.stacks.has(releaseStack())).toBe(false);
  });

  it('refuses a bundle, an app ref of another environment and one that is not ours', async () => {
    const h = harness();
    await expect(
      h.port.deploy(release('function', { artifact: { kind: 'bundle', ref: 'b.zip' } })),
    ).rejects.toBeInstanceOf(ReleaseArtifactUnsupportedError);
    await expect(
      h.port.deploy(release('function', { environment: PREVIEW })),
    ).rejects.toBeInstanceOf(OrchestratorApiError);
    await expect(
      h.port.deploy(release('function', { appRef: 'motir-deploy-check-x' })),
    ).rejects.toBeInstanceOf(HostingAppNameInvalidError);
    expect(h.clientsFor).toEqual([]);
  });
});

describe('ensureApp and the push credential', () => {
  it.each([
    [PRODUCTION, APP, 'mh/cmrepo1/production', 'mh-cmrepo1-production-push'],
    [PREVIEW, PREVIEW_APP, 'mh/cmrepo1/preview', 'mh-cmrepo1-preview-push'],
  ] as const)(
    'names the app and namespace and mints a federated credential (%o)',
    async (environment, appRef, pushNamespace, role) => {
      const h = harness();
      const app = await h.port.ensureApp({ repositoryId: RID, environment });

      expect(app).toEqual({ appRef, pushNamespace });
      expect(app.appRef).toBe(hostingAppNames('mh-', RID, environment).appRef);
      expect(parseAwsAppRef(app.appRef)).toEqual({ repositoryId: RID, environment });
      expect(creates(h)).toEqual([
        'createStack:motir-network',
        'createStack:motir-registry-cmrepo1',
      ]);
      expect(
        h.clients.cloudformation.stacks.get('motir-registry-cmrepo1')!.parameters,
      ).toMatchObject({
        GithubRepositoryId: GITHUB.githubRepositoryId,
        GithubOwnerId: GITHUB.githubOwnerId,
      });

      const credential = await h.port.mintDeployCredential({ pushNamespace });
      expect(credential).toEqual({
        kind: 'federated',
        pushNamespace,
        subject: `arn:aws:iam::${ACCOUNT}:role/${role}`,
      });
      expect(credential).not.toHaveProperty('value');
    },
  );

  it('answers the names with no AWS call while the account is not ready', async () => {
    const h = harness({ ready: false });
    expect(await h.port.ensureApp({ repositoryId: RID, environment: PRODUCTION })).toEqual({
      appRef: APP,
      pushNamespace: 'mh/cmrepo1/production',
    });
    await expect(
      h.port.mintDeployCredential({ pushNamespace: 'mh/cmrepo1/production' }),
    ).rejects.toBeInstanceOf(RegistryNotReadyError);
    expect(h.clientsFor).toEqual([]);
  });

  it('fails a repository with no GitHub ids before any AWS call', async () => {
    const h = harness();
    const port = createAwsHostingDeployPort({ ...h.deps, githubIdsOf: async () => null });
    await expect(
      port.ensureApp({ repositoryId: RID, environment: PRODUCTION }),
    ).rejects.toBeInstanceOf(GithubRepositoryIdsMissingError);
    expect(h.clients.cloudformation.calls).toEqual([]);
  });
});

describe('ensurePushNamespace (MOTIR-5775)', () => {
  it('applies the network then the registry and answers its repository URI; revoking is a no-op', async () => {
    const h = harness();
    const made = await h.port.ensurePushNamespace({ repositoryId: RID, kind: 'preview' });
    expect(made).toEqual({
      pushNamespace: 'mh/cmrepo1/preview',
      imageRepository: expect.stringMatching(/\.dkr\.ecr\..+\/mh\/cmrepo1\/preview$/),
    });
    // The push roles trust the network stack's OIDC provider (MOTIR-13738).
    expect(creates(h)).toEqual(['createStack:motir-network', 'createStack:motir-registry-cmrepo1']);
    expect(h.networkUses).toEqual([ORG]);
    // Told once the network stands, not as it is asked for (MOTIR-13742).
    expect(h.networkReadies).toEqual([[ORG, 'CREATE_COMPLETE']]);
    await expect(
      h.port.revokeDeployCredentials({ pushNamespace: made.pushNamespace }),
    ).resolves.toEqual({ revoked: 0 });
  });

  it('with no push to follow, applies the registry alone and leaves the network as it is', async () => {
    const h = harness();
    const made = await h.port.ensurePushNamespace({
      repositoryId: RID,
      kind: 'preview',
      pushFollows: false,
    });
    expect(made.pushNamespace).toBe('mh/cmrepo1/preview');
    expect(creates(h)).toEqual(['createStack:motir-registry-cmrepo1']);
    expect(h.networkUses).toEqual([]);
    expect(h.networkReadies).toEqual([]);
  });

  it('refuses while the account is not ready, with no AWS call', async () => {
    const h = harness({ ready: false });
    await expect(
      h.port.ensurePushNamespace({ repositoryId: RID, kind: 'production' }),
    ).rejects.toBeInstanceOf(RegistryNotReadyError);
    expect(h.clientsFor).toEqual([]);
  });

  it('fails a repository with no GitHub ids, and a registry stack with no repository URI', async () => {
    const h = harness();
    const noIds = createAwsHostingDeployPort({ ...h.deps, githubIdsOf: async () => null });
    await expect(
      noIds.ensurePushNamespace({ repositoryId: RID, kind: 'preview' }),
    ).rejects.toBeInstanceOf(GithubRepositoryIdsMissingError);
    await h.port.ensurePushNamespace({ repositoryId: RID, kind: 'production' });
    const stack = h.clients.cloudformation.stacks.get('motir-registry-cmrepo1')!;
    delete (stack.outputs as Record<string, string>)['ProductionRepositoryUri'];
    await expect(
      h.port.ensurePushNamespace({ repositoryId: RID, kind: 'production' }),
    ).rejects.toBeInstanceOf(RegistryNotReadyError);
  });
});

describe('rollback', () => {
  it('answers NoPreviousReleaseError for a first release and ReleaseNotFoundError for none', async () => {
    const h = harness();
    await expect(h.port.rollback({ appRef: APP, environment: PRODUCTION })).rejects.toBeInstanceOf(
      ReleaseNotFoundError,
    );
    await h.port.deploy(release('function'));
    await expect(h.port.rollback({ appRef: APP, environment: PRODUCTION })).rejects.toBeInstanceOf(
      NoPreviousReleaseError,
    );
    await h.port.deploy(release('container', { appRef: PREVIEW_APP, environment: PREVIEW }));
    await expect(
      h.port.rollback({ appRef: PREVIEW_APP, environment: PREVIEW }),
    ).rejects.toBeInstanceOf(NoPreviousReleaseError);
    await expect(h.port.rollback({ appRef: APP, environment: PREVIEW })).rejects.toBeInstanceOf(
      OrchestratorApiError,
    );
  });
});

describe('the edges of routing', () => {
  it('pulls a tag by the digest it names when the artifact has none, and skips the database when none is declared', async () => {
    const h = harness();
    await h.port.deploy(
      release('function', {
        artifact: { kind: 'image', ref: 'registry.example/app:v7' },
        runtime: { ...release('function').runtime, database: { kind: 'none' } },
      }),
    );
    const parameters = h.clients.cloudformation.stacks.get(releaseStack())!.parameters;
    expect(parameters['ImageUri']).toBe(
      `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/mh/cmrepo1/production@${fakeImageDigest('mh/cmrepo1/production', 'v7')}`,
    );
    expect(parameters['DatabaseSecretArn']).toBe('');
    expect(h.clients.cloudformation.stacks.has('motir-database-cmrepo1')).toBe(false);
  });

  it('runs a container with no size given', async () => {
    const h = harness();
    const handle = await h.port.deploy(release('container', { size: undefined }));
    expect((await h.port.describe(handle)).state).toBe('healthy');
  });

  it('treats a ready answer with no account id as not ready', async () => {
    const h = harness();
    const port = createAwsHostingDeployPort({
      ...h.deps,
      ensureTenantAccount: async () => ({ ready: true, accountId: null }),
    });
    const held = await port.deploy(release('function'));
    expect((await port.describe({ ...held, providerRef: 'elsewhere' })).originCredential).toBe(
      'none',
    );
    expect(h.clientsFor).toEqual([]);
  });

  it('works with only the required dependencies', async () => {
    const h = harness();
    const { sleep: _s, pollMs: _p, timeoutMs: _t, log: _l, now: _n, ...required } = h.deps;
    const port = createAwsHostingDeployPort(required);
    await expect(port.deploy(release(undefined))).rejects.toBeInstanceOf(ReleaseShapeRequiredError);
    const app = await port.ensureApp({ repositoryId: RID, environment: PRODUCTION });
    expect(app.appRef).toBe(APP);
  });

  it('lists a release still deploying under its first id, and not a stack of another repository', async () => {
    const h = harness();
    const handle = await h.port.deploy(release('function'));
    const stack = h.clients.cloudformation.stacks.get(releaseStack())!;
    delete stack.outputs['LiveVersion'];
    expect(await h.port.listReleases({ appRef: APP })).toEqual([{ handle, state: 'deploying' }]);
    stack.tags['motir:repository'] = 'cmother1';
    expect(await h.port.listReleases({ appRef: APP })).toEqual([]);
    stack.tags['motir:repository'] = RID;
    expect(await h.port.destroyApp({ appRef: APP })).toMatchObject([
      { releaseId: handle.releaseId },
    ]);
  });

  it('destroys what it cannot route with zero usage, and a bare preview app', async () => {
    const h = harness();
    const usage = await h.port.destroy(
      {
        target: 'aws',
        appRef: APP,
        environment: PRODUCTION,
        releaseId: 'mh-cmrepo1:9',
        providerRef: 'elsewhere',
      },
      'reaped',
    );
    expect(usage).toMatchObject({ releaseId: 'mh-cmrepo1:9', runningSeconds: 0 });
    expect(usage.compute).toBeUndefined();
    expect(
      await h.port.usageSince(
        {
          target: 'aws',
          appRef: APP,
          environment: PRODUCTION,
          releaseId: 'mh-cmrepo1:9',
          providerRef: 'elsewhere',
        },
        T0,
      ),
    ).toMatchObject({ runningSeconds: 0 });
    expect(await h.port.destroyApp({ appRef: PREVIEW_APP })).toEqual([]);
  });

  it('passes a provider failure in a rollback through unchanged', async () => {
    const h = harness();
    await h.port.deploy(release('function'));
    h.clients.lambda.failAt('getAlias', 1);
    await expect(
      h.port.rollback({ appRef: APP, environment: PRODUCTION }),
    ).rejects.not.toBeInstanceOf(NoPreviousReleaseError);
  });
});

describe('the release-id helpers', () => {
  it('maps provider releases to port ids and back to shapes', () => {
    expect(portReleaseId('function', APP, '3')).toBe('mh-cmrepo1:3');
    expect(
      portReleaseId(
        'container',
        APP,
        `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/mh-cmrepo1:12`,
      ),
    ).toBe('mh-cmrepo1:12');
    expect(portReleaseId('function', APP, null)).toBeNull();
    expect(shapeOfProviderRef('container:motir-release-mh-x')).toBe('container');
    expect(shapeOfProviderRef('fake-mh-x')).toBeNull();
    expect(shapeOfReleaseStack({ AppRef: 'x' })).toBeNull();
    expect(() => parseAwsAppRef('mh-CAPS')).toThrow(HostingAppNameInvalidError);
  });

  it('exports no AWS SDK type from the adapter files', () => {
    for (const file of ['hostingAdapter.ts', 'releaseIds.ts']) {
      const source = readFileSync(join(__dirname, '../src/adapters/aws/tenant', file), 'utf8');
      expect(source).not.toMatch(/@aws-sdk/);
    }
  });
});

describe('the function front door (MOTIR-10129, to MOTIR-10128)', () => {
  it('answers origin_secret for both shapes', () => {
    expect(originCredentialOf('function')).toBe('origin_secret');
    expect(originCredentialOf('container')).toBe('origin_secret');
  });

  it('holds a function release while the account is not ready with origin_secret', async () => {
    const h = harness({ ready: false });
    const held = await h.port.deploy(release('function'));
    expect((await h.port.describe(held)).originCredential).toBe('origin_secret');
  });

  it('describes a function release at its front door with the origin secret it was given', async () => {
    const h = harness();
    const handle = await h.port.deploy(release('function'));
    const fn = h.clients.lambda.functions.get(APP)!;
    expect(await h.port.describe(handle)).toEqual({
      state: 'healthy',
      releaseId: awsReleaseId(APP, 1),
      previousReleaseId: null,
      upstreamAddress: fn.frontDoorUrl,
      originCredential: 'origin_secret',
    });
    expect(fn.frontDoorUrl).toMatch(/^https:\/\/[a-f0-9]+\.lambda-url\.us-east-1\.on\.aws\/$/);
    expect(fn.frontDoorUrl).not.toBe(fn.url);
    // The secret the front door admits is the one every forwarder derives.
    const stack = h.clients.cloudformation.stacks.get(releaseStack())!;
    expect(stack.parameters['OriginSecret']).toBe(deriveOriginSecret(KEY, APP));
    expectNoSecret(h, handle, await h.port.describe(handle));
  });

  it("describes a container release at its network's https front door (MOTIR-11846)", async () => {
    const h = harness();
    const handle = await h.port.deploy(release('container'));
    expect(await h.port.describe(handle)).toEqual({
      state: 'healthy',
      releaseId: awsReleaseId(APP, 1),
      previousReleaseId: null,
      upstreamAddress: expect.stringMatching(/^https:\/\/[a-z0-9]+\.cloudfront\.net$/),
      originCredential: 'origin_secret',
    });
  });
});

// ── The runtime reads (MOTIR-12104) ─────────────────────────────────────────

const MIN = 60_000;
const FUNCTION_GROUP = `/aws/lambda/${APP}`;
const CONTAINER_GROUP = `/motir/hosting/${APP}`;
const REPORT = (id: string, used = 90, size = 512, extra = '') =>
  `REPORT RequestId: ${id}\tDuration: 12.3 ms\tBilled Duration: 13 ms\tMemory Size: ${size} MB\tMax Memory Used: ${used} MB${extra ? `\t${extra}` : ''}\n`;
const EXIT = (id: string, how: string) =>
  `RequestId: ${id} Error: Runtime exited with error: ${how}\nRuntime.ExitError\n`;

async function deployed(shape: ReleaseShape) {
  const h = harness();
  const handle = await h.port.deploy(release(shape));
  const at = (ms: number) => new Date(h.deps.now!().getTime() + ms);
  return { ...h, handle, at };
}

describe.each<[ReleaseShape, string]>([
  ['function', FUNCTION_GROUP],
  ['container', CONTAINER_GROUP],
])('readLogs on the %s shape (MOTIR-12104)', (shape, group) => {
  it('reads the release’s group newest first, a cursor at a time, no line twice', async () => {
    const h = await deployed(shape);
    h.advance(3600);
    for (let i = 0; i < 9; i += 1)
      h.clients.logs.write(group, h.at(-50 * MIN + i * MIN), `line ${i}\n`);
    h.clients.logs.pageSize = 2;
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let round = 0; round < 10; round += 1) {
      const page = await h.port.readLogs(h.handle, { limit: 4, ...(cursor ? { cursor } : {}) });
      seen.push(...page.lines.map((l) => l.message));
      if (!page.cursor) break;
      cursor = page.cursor;
    }
    expect(seen).toEqual(Array.from({ length: 9 }, (_, i) => `line ${8 - i}`));
    expect(new Set(h.clients.logs.queries.map((q) => q.group))).toEqual(new Set([group]));
  });

  it('honours since, until, the limit and a case-insensitive literal filter', async () => {
    const h = await deployed(shape);
    h.advance(3600);
    h.clients.logs.write(group, h.at(-40 * MIN), 'GET /a?b-{c} 500 ERROR');
    h.clients.logs.write(group, h.at(-30 * MIN), 'get /A?B-{C} 200 fine');
    h.clients.logs.write(group, h.at(-20 * MIN), 'get /a?bx 200 fine');
    h.clients.logs.write(group, h.at(-10 * MIN), 'GET /a?b-{c} 503 error');
    const page = await h.port.readLogs(h.handle, {
      since: h.at(-35 * MIN),
      until: h.at(-5 * MIN),
      filter: 'a?B-{c',
      limit: 5,
    });
    expect(page).toEqual({
      lines: [
        { at: h.at(-10 * MIN), stream: 'app', message: 'GET /a?b-{c} 503 error' },
        { at: h.at(-30 * MIN), stream: 'app', message: 'get /A?B-{C} 200 fine' },
      ],
      cursor: null,
    });
    // The filter went to CloudWatch as a two-case literal, never as syntax.
    expect(h.clients.logs.queries[0]!.filterPattern).toBe('%[aA]\\?[bB]-\\{[cC]%');
    const limited = await h.port.readLogs(h.handle, { limit: 1 });
    expect(limited.lines.map((l) => l.message)).toEqual(['GET /a?b-{c} 503 error']);
    expect(limited.cursor).not.toBeNull();
  });

  it('answers an existing group with no matching line as an empty page', async () => {
    const h = await deployed(shape);
    h.clients.logs.write(group, h.at(-MIN), 'hello');
    expect(await h.port.readLogs(h.handle, { filter: 'nothing like it', limit: 5 })).toEqual({
      lines: [],
      cursor: null,
    });
  });

  it('matches a filter CloudWatch cannot carry in the window alone', async () => {
    const h = await deployed(shape);
    h.clients.logs.write(group, h.at(-MIN), 'café ouvert');
    h.clients.logs.write(group, h.at(-2 * MIN), 'cafe ferme');
    const page = await h.port.readLogs(h.handle, { filter: 'CAFÉ', limit: 5 });
    expect(page.lines.map((l) => l.message)).toEqual(['café ouvert']);
    expect(h.clients.logs.queries.every((q) => q.filterPattern === undefined)).toBe(true);
  });

  it('throws LogsUnavailableError for a missing group, a refusal, a throttle and the role', async () => {
    const h = await deployed(shape);
    const missing = await h.port.readLogs(h.handle, { limit: 5 }).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(LogsUnavailableError);
    expect(missing).toMatchObject({ target: 'aws', reason: LOG_GROUP_MISSING });

    h.clients.logs.write(group, h.at(-MIN), 'line');
    for (const [code, status] of [
      ['AccessDeniedException', 403],
      ['ThrottlingException', 400],
    ] as const) {
      h.clients.logs.refuseNext(code, status);
      const refused = await h.port.readLogs(h.handle, { limit: 5 }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(LogsUnavailableError);
      expect((refused as LogsUnavailableError).reason).toContain(`logs ${code}`);
    }
    vi.spyOn(h.clients.logs, 'filterLogEvents').mockRejectedValueOnce(
      new TenantRoleUnavailableError(ACCOUNT, 'AccessDenied'),
    );
    await expect(h.port.readLogs(h.handle, { limit: 5 })).rejects.toMatchObject({
      reason: 'the tenant deploy role could not be assumed (AccessDenied)',
    });
    vi.spyOn(h.clients.logs, 'filterLogEvents').mockRejectedValueOnce(new TypeError('a bug'));
    await expect(h.port.readLogs(h.handle, { limit: 5 })).rejects.toBeInstanceOf(TypeError);
    expect((await h.port.readLogs(h.handle, { limit: 5 })).lines).toHaveLength(1);
  });
});

describe('readLogs and readHealth with no release to read (MOTIR-12104)', () => {
  const HANDLE: ReleaseHandle = {
    target: 'aws',
    appRef: APP,
    environment: PRODUCTION,
    releaseId: awsReleaseId(APP, 1),
    providerRef: `function:${releaseStack()}`,
  };

  it('answers logs unavailable and health deploying while the account is not ready', async () => {
    const h = harness({ ready: false });
    const logs = await h.port.readLogs(HANDLE, { limit: 5 }).catch((e: unknown) => e);
    expect(logs).toBeInstanceOf(LogsUnavailableError);
    expect(logs).toMatchObject({ target: 'aws', reason: TENANT_ACCOUNT_NOT_READY });
    expect(await h.port.readHealth(HANDLE)).toEqual({ state: 'deploying', since: T0 });
    expect(h.clientsFor).toEqual([]);
  });

  it('answers ReleaseNotFoundError for an app with no release stack', async () => {
    const h = harness();
    await expect(h.port.readLogs(HANDLE, { limit: 5 })).rejects.toBeInstanceOf(
      ReleaseNotFoundError,
    );
    await expect(h.port.readHealth(HANDLE)).rejects.toBeInstanceOf(ReleaseNotFoundError);
  });

  it('answers logs unavailable when the stack read itself is refused', async () => {
    const h = harness();
    h.clients.cloudformation.failAt('describeStack', 1);
    await expect(h.port.readLogs(HANDLE, { limit: 5 })).rejects.toBeInstanceOf(
      LogsUnavailableError,
    );
    h.clients.cloudformation.failAt('describeStack', 1);
    await expect(h.port.readHealth(HANDLE)).rejects.toBeInstanceOf(RuntimeHealthUnavailableError);
  });
});

describe('readHealth on the container shape (MOTIR-12104)', () => {
  const service = (h: Harness) => h.clients.ecs.services.get(APP)!;
  const runningTask = (h: Harness) =>
    h.clients.ecs.tasks.find((t) => t.service === APP && t.lastStatus === 'RUNNING')!;

  it('is running since its task started, with no last exit', async () => {
    const h = await deployed('container');
    const started = runningTask(h).startedAt!;
    h.advance(60);
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'running', since: started });
  });

  it('is deploying while the primary rollout is in progress, since it began', async () => {
    const h = await deployed('container');
    const svc = service(h);
    svc.deployments = [{ ...svc.deployments[0]!, rolloutState: 'IN_PROGRESS', createdAt: T0 }];
    svc.pendingPolls = 5;
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'deploying', since: T0 });
  });

  it('is suspended at desired count 0, since its last task stopped', async () => {
    const h = await deployed('container');
    h.advance(120);
    h.clients.ecs.stopTask(runningTask(h).taskArn, { stopCode: 'ServiceSchedulerInitiated' });
    service(h).desiredCount = 0;
    h.advance(60);
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'suspended',
      since: new Date(T0.getTime() + 120_000),
    });
  });

  it('is exited with the essential container’s code when its task stopped and none runs', async () => {
    const h = await deployed('container');
    h.advance(300);
    h.clients.ecs.stopTask(runningTask(h).taskArn, { exitCode: 3 });
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'exited',
      exitCode: 3,
      since: new Date(T0.getTime() + 300_000),
    });
  });

  it('is oom_killed when its newest stopped task hit the memory limit', async () => {
    const h = await deployed('container');
    h.advance(300);
    h.clients.ecs.stopTask(runningTask(h).taskArn, {
      exitCode: 137,
      reason: 'OutOfMemoryError: Container killed due to memory usage',
    });
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'oom_killed',
      since: new Date(T0.getTime() + 300_000),
    });
  });

  it('is running again after ECS replaced a crashed task, carrying that exit', async () => {
    const h = await deployed('container');
    h.advance(300);
    h.clients.ecs.stopTask(runningTask(h).taskArn, {
      exitCode: 137,
      reason: 'OutOfMemoryError: Container killed due to memory usage',
    });
    h.advance(30);
    const replacement = h.clients.ecs.startTask(APP);
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'running',
      since: replacement.startedAt,
      lastExit: { exitCode: 137, oomKilled: true, at: new Date(T0.getTime() + 300_000) },
    });
  });

  it('throws rather than guessing when ECS refuses the read', async () => {
    const h = await deployed('container');
    h.clients.ecs.failAt('listTasks', 1);
    const error = await h.port.readHealth(h.handle).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimeHealthUnavailableError);
    expect(error).toMatchObject({ target: 'aws' });
    expect((error as RuntimeHealthUnavailableError).reason).toContain('ecs InjectedFault');
  });
});

describe('the container health classification (MOTIR-12104)', () => {
  const NOW = new Date('2026-11-23T12:00:00Z');
  const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * MIN);
  const svc = (overrides: Partial<TenantEcsService> = {}): TenantEcsService => ({
    taskDefinition: 'td:2',
    desiredCount: 1,
    runningCount: 0,
    deployments: [
      {
        taskDefinition: 'td:2',
        status: 'PRIMARY',
        rolloutState: 'COMPLETED',
        createdAt: at(30),
        updatedAt: at(25),
      },
    ],
    ...overrides,
  });
  const task = (overrides: Partial<TenantEcsTask>): TenantEcsTask => ({
    taskArn: 't',
    taskDefinition: 'td:2',
    lastStatus: 'STOPPED',
    startedAt: at(29),
    stoppedAt: at(10),
    cpu: 256,
    memory: 512,
    stopCode: 'EssentialContainerExited',
    stoppedReason: 'Essential container in task exited',
    container: { exitCode: 1, reason: null },
    ...overrides,
  });
  const health = (
    service: TenantEcsService | null,
    tasks: TenantEcsTask[],
    stackCreatedAt: Date | null = at(40),
  ) => containerRuntimeHealth({ service, tasks, stackCreatedAt, now: NOW });

  it('is deploying with no service yet, since the stack (or now)', () => {
    expect(health(null, [])).toEqual({ state: 'deploying', since: at(40) });
    expect(health(null, [], null)).toEqual({ state: 'deploying', since: NOW });
  });

  it('is deploying while a task is still starting, and never decided by an older revision', () => {
    expect(
      health(svc(), [
        task({ taskDefinition: 'td:1', stoppedAt: at(5), stopCode: 'ServiceSchedulerInitiated' }),
        task({ lastStatus: 'PROVISIONING', stoppedAt: null, stopCode: null, container: null }),
      ]),
    ).toEqual({ state: 'deploying', since: at(30) });
  });

  it('reads a scale-in with no task left as suspended since the deployment changed', () => {
    expect(health(svc({ desiredCount: 0 }), [])).toEqual({ state: 'suspended', since: at(25) });
    expect(health(svc({ desiredCount: 0, deployments: [] }), [])).toEqual({
      state: 'suspended',
      since: at(40),
    });
  });

  it('carries no last exit for a crash before the deployment began, nor for ECS’s own stops', () => {
    const running = task({ lastStatus: 'RUNNING', stoppedAt: null, startedAt: at(20) });
    expect(
      health(svc(), [
        running,
        task({ stoppedAt: at(35) }),
        task({ stoppedAt: at(15), stopCode: 'ServiceSchedulerInitiated', container: null }),
        task({ lastStatus: 'DEPROVISIONING', stoppedAt: null }),
      ]),
    ).toEqual({ state: 'running', since: at(20) });
  });

  it('reads an OOM from the task’s reason, and an exit with no code as null', () => {
    expect(
      health(svc(), [
        task({
          stopCode: 'TaskFailedToStart',
          stoppedReason: 'OutOfMemoryError: x',
          container: null,
        }),
      ]),
    ).toEqual({ state: 'oom_killed', since: at(10) });
    expect(health(svc(), [task({ container: null })])).toEqual({
      state: 'exited',
      exitCode: null,
      since: at(10),
    });
    const running = task({ lastStatus: 'RUNNING', stoppedAt: null, startedAt: null });
    expect(health(svc(), [running, task({ container: null, stoppedAt: at(20) })])).toEqual({
      state: 'running',
      since: at(30),
      lastExit: { exitCode: null, oomKilled: false, at: at(20) },
    });
  });
});

describe('readHealth on the function shape (MOTIR-12104)', () => {
  const VERSION = '1';

  async function fn() {
    const h = await deployed('function');
    h.advance(3600);
    h.clients.lambda.setVersionFacts(APP, VERSION, { lastModified: T0 });
    return h;
  }

  it('is suspended with no invocation in the window, since the last one before it', async () => {
    const h = await fn();
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'suspended', since: T0 });
    h.clients.logs.write(FUNCTION_GROUP, h.at(-20 * MIN), REPORT('r0'));
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'suspended',
      since: h.at(-20 * MIN),
    });
  });

  it('is running with an invocation in the window, since the first one', async () => {
    const h = await fn();
    h.clients.logs.write(FUNCTION_GROUP, h.at(-3 * MIN), 'START RequestId: r1 Version: 1');
    h.clients.logs.write(FUNCTION_GROUP, h.at(-3 * MIN + 5), 'GET / 200');
    h.clients.logs.write(FUNCTION_GROUP, h.at(-3 * MIN + 10), REPORT('r1'));
    h.clients.logs.write(FUNCTION_GROUP, h.at(-MIN), REPORT('r2'));
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'running',
      since: h.at(-3 * MIN + 10),
    });
  });

  it('is running with a ready provisioned instance, and deploying while it is provisioned', async () => {
    const h = await fn();
    h.clients.lambda.setProvisioned(APP, 'live', 'READY');
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'running', since: T0 });
    h.clients.lambda.setProvisioned(APP, 'live', 'IN_PROGRESS');
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'deploying', since: T0 });
  });

  it('is deploying for a pending version or an update in progress, exited for a failed one', async () => {
    const h = await fn();
    h.clients.lambda.setState(APP, VERSION, 'pending');
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'deploying', since: T0 });
    h.clients.lambda.setState(APP, VERSION, 'active');
    h.clients.lambda.setVersionFacts(APP, VERSION, {
      lastModified: T0,
      lastUpdateStatus: 'inprogress',
    });
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'deploying', since: T0 });
    h.clients.lambda.setState(APP, VERSION, 'failed');
    h.clients.lambda.setVersionFacts(APP, VERSION, { lastModified: T0 });
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'exited',
      exitCode: null,
      since: T0,
    });
  });

  it('is deploying with no live alias yet, since the stack was created', async () => {
    const h = await fn();
    h.clients.lambda.functions.get(APP)!.alias = null;
    const created = h.clients.cloudformation.stacks.get(releaseStack())!.createdAt;
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'deploying', since: created });
  });

  it('is deploying since now when CloudFormation gives no creation time', async () => {
    const h = await fn();
    h.clients.lambda.functions.get(APP)!.alias = null;
    const describe = h.clients.cloudformation.describeStack.bind(h.clients.cloudformation);
    vi.spyOn(h.clients.cloudformation, 'describeStack').mockImplementation(async (name) => {
      const stack = await describe(name);
      return stack ? { ...stack, createdAt: undefined } : null;
    });
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'deploying', since: h.at(0) });
  });

  it('is exited with the runtime’s code, and oom_killed at the memory limit, from its own lines', async () => {
    const h = await fn();
    h.clients.logs.write(FUNCTION_GROUP, h.at(-4 * MIN), REPORT('r1'));
    h.clients.logs.write(FUNCTION_GROUP, h.at(-2 * MIN), EXIT('r2', 'exit status 2'));
    h.clients.logs.write(
      FUNCTION_GROUP,
      h.at(-2 * MIN + 1),
      REPORT('r2', 90, 512, 'Status: error\tError Type: Runtime.ExitError'),
    );
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'exited',
      exitCode: 2,
      since: h.at(-2 * MIN),
    });
    h.clients.logs.write(
      FUNCTION_GROUP,
      h.at(-MIN),
      REPORT('r3', 512, 512, 'Status: error\tError Type: Runtime.OutOfMemory'),
    );
    expect(await h.port.readHealth(h.handle)).toEqual({
      state: 'oom_killed',
      since: h.at(-MIN),
    });
  });

  it('throws rather than answering running when Lambda or the log read is refused', async () => {
    const h = await fn();
    h.clients.logs.write(FUNCTION_GROUP, h.at(-MIN), REPORT('r1'));
    h.clients.logs.refuseNext('ThrottlingException', 400);
    const throttled = await h.port.readHealth(h.handle).catch((e: unknown) => e);
    expect(throttled).toBeInstanceOf(RuntimeHealthUnavailableError);
    expect((throttled as RuntimeHealthUnavailableError).reason).toContain(
      'logs ThrottlingException',
    );

    h.clients.lambda.failAt('getAlias', 1);
    await expect(h.port.readHealth(h.handle)).rejects.toBeInstanceOf(RuntimeHealthUnavailableError);
    vi.spyOn(h.clients.lambda, 'getProvisionedConcurrency').mockRejectedValueOnce(
      new TenantRoleUnavailableError(ACCOUNT, 'ExpiredToken'),
    );
    await expect(h.port.readHealth(h.handle)).rejects.toMatchObject({
      reason: 'the tenant deploy role could not be assumed (ExpiredToken)',
    });
    vi.spyOn(h.clients.lambda, 'getProvisionedConcurrency').mockRejectedValueOnce(
      new TypeError('a bug'),
    );
    await expect(h.port.readHealth(h.handle)).rejects.toBeInstanceOf(TypeError);
    expect(await h.port.readHealth(h.handle)).toEqual({ state: 'running', since: h.at(-MIN) });
  });
});
