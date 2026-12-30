// MOTIR-10010 — what the AWS hosting adapter asks Motir, wired: the repository
// row's organisation, whether it is a customer repository, its GitHub ids, and
// the tenant account answer; plus the GitHub owner-id read. Against the real
// database for the rows; GitHub is a stubbed fetch. The owner-id read goes
// through the installation of the org the repository lives in (MOTIR-12469):
// `ownedOrgTargetFor` runs for real over fleet account rows, and only the token
// mint behind `resolveOrgAuth` is stood in.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CustomerRepositoryRefusedError,
  GithubRepositoryIdsMissingError,
  createFakeTenantClients,
  setAwsTenantClientsOverrideForTests,
} from '@motir/orchestrator';
import { TENANT_ACCOUNT_REGION } from '@/lib/ciFleet/hostingTenantAccounts';
import { resetOwnedOrgCache } from '@/lib/ciMetering/ownedOrgs';
import type { GithubOrgTarget } from '@/lib/github/orgTarget';
import { RepositoryOwnerIdApiError, githubRepositoryOwnerId } from '@/lib/github/repositoryOwnerId';
import {
  createConfiguredAwsHostingPort,
  createConfiguredTenantNetworkRemoval,
  getAwsDatabaseUsageReader,
} from '@/lib/orchestrator/awsHosting';
import { hostingTenantAccountRepository } from '@/lib/repositories/hostingTenantAccountRepository';
import { fleetShardService } from '@/lib/services/fleetShardService';
import { withSystemContext } from '@/lib/workspaces/context';
import {
  HostingRepositoryNotFoundError,
  awsHostingLookupService,
} from '@/lib/services/awsHostingLookupService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// No target is `provisioningAuth()` — the fallback org's installation; a target
// is a token minted from THAT installation, so the token names which one it was.
const resolveOrgAuth = vi.hoisted(() =>
  vi.fn(async (target?: GithubOrgTarget) =>
    target
      ? {
          org: target.org,
          installationId: target.installationId,
          token: `ghs_${target.installationId}`,
        }
      : { org: 'motir-hosted', installationId: '1', token: 'ghs_never' },
  ),
);
vi.mock('@/lib/github/orgTarget', () => ({ resolveOrgAuth }));

/** The fallback provisioning org, and a tenant's ASSIGNED org (a fleet account's). */
const FALLBACK_ORG = 'motir-hosted';
const ASSIGNED_ORG = 'Motir-Ratelimit-A';
const ASSIGNED_INSTALLATION = '88001';

let seq = 0;

/** A fleet account whose GitHub org is the tenant's assigned org. */
async function seedAssignedOrgAccount() {
  await fleetShardService.createShard({
    name: 'ci-runner-ratelimit-a',
    fleetKind: 'ci_runner',
    provider: 'fly',
    state: 'active',
    githubOrg: ASSIGNED_ORG,
    githubInstallationId: ASSIGNED_INSTALLATION,
    flyOrg: 'motir',
    flyApp: 'motir-ci-ratelimit-a',
    flyRegion: 'iad',
    credentialRef: 'FLEET_SHARD_TEST_TOKEN',
    limits: { machineLimit: 50 },
  });
}

// Rows from another file in the shard can point at an account with
// `onDelete: Restrict`; unbind them before the delete (as ownedOrgs.test.ts does).
async function clearAccounts() {
  const unbind = { where: { fleetShardId: { not: null } }, data: { fleetShardId: null } };
  await adminDb.agentInstance.updateMany(unbind);
  await adminDb.fleetInFlightSlot.updateMany(unbind);
  await adminDb.ciRunnerProvisioningIntent.updateMany(unbind);
  await adminDb.fleetShard.deleteMany({});
  resetOwnedOrgCache();
}

async function seedRepo(seedSource: string, githubRepoId?: string, owner: string = FALLBACK_ORG) {
  seq += 1;
  const fx = await makeWorkItemFixture({ name: `Hosting ${seq}` });
  const { organizationId } = await adminDb.workspace.findUniqueOrThrow({
    where: { id: fx.workspaceId },
    select: { organizationId: true },
  });
  let realized: { id: string } | null = null;
  if (githubRepoId) {
    const installation = await adminDb.githubInstallation.create({
      data: {
        installationId: `inst-${fx.workspaceId}`,
        workspaceId: fx.workspaceId,
        accountLogin: owner,
        accountType: 'Organization',
        provider: 'github',
      },
    });
    realized = await adminDb.githubRepo.create({
      data: {
        installationId: installation.id,
        workspaceId: fx.workspaceId,
        organizationId,
        repoId: githubRepoId,
        owner,
        name: `repo-${seq}`,
        defaultBranch: 'main',
        archived: false,
        provider: 'github',
      },
    });
  }
  const row = await adminDb.projectRepo.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      role: 'web',
      position: 'a0',
      name: `repo-${seq}`,
      seedSource,
      ...(realized ? { githubRepoId: realized.id } : {}),
    },
  });
  return { organizationId, repositoryId: row.id };
}

beforeEach(async () => {
  await truncateAuthTables();
  await clearAccounts();
  resolveOrgAuth.mockClear();
  vi.stubEnv('GITHUB_FALLBACK_ORG', FALLBACK_ORG);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await clearAccounts();
});

afterAll(async () => {
  await truncateAuthTables();
});

describe('awsHostingLookupService', () => {
  it("answers a Motir repository's organisation, not a customer's, and its GitHub ids", async () => {
    const { organizationId, repositoryId } = await seedRepo('blank', '7001');

    expect(await awsHostingLookupService.organizationOf(repositoryId)).toBe(organizationId);
    expect(await awsHostingLookupService.isCustomerRepository(repositoryId)).toBe(false);
    const ownerIdOf = vi.fn(async () => '9002');
    expect(await awsHostingLookupService.githubIdsOf(repositoryId, { ownerIdOf })).toEqual({
      githubRepositoryId: '7001',
      githubOwnerId: '9002',
    });
    // The owner login the row mirrored travels with the id: it picks the installation.
    expect(ownerIdOf).toHaveBeenCalledWith('7001', FALLBACK_ORG);
  });

  it("reads an assigned-org repository's owner through THAT org's installation (MOTIR-12469)", async () => {
    await seedAssignedOrgAccount();
    // Mirrored as GitHub echoes it — a different casing than the account row's.
    const { repositoryId } = await seedRepo('blank', '7101', 'motir-ratelimit-a');
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ owner: { id: 9101 } }),
    );
    vi.stubGlobal('fetch', fetch);

    expect(await awsHostingLookupService.githubIdsOf(repositoryId)).toEqual({
      githubRepositoryId: '7101',
      githubOwnerId: '9101',
    });
    expect(resolveOrgAuth).toHaveBeenCalledWith({
      org: ASSIGNED_ORG,
      installationId: ASSIGNED_INSTALLATION,
      role: 'provisioning',
    });
    const headers = fetch.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers['authorization']).toBe(`Bearer ghs_${ASSIGNED_INSTALLATION}`);
  });

  it('calls a repository seeded from the organisation a customer repository', async () => {
    const { repositoryId } = await seedRepo('organization');
    expect(await awsHostingLookupService.isCustomerRepository(repositoryId)).toBe(true);
    expect(await awsHostingLookupService.githubIdsOf(repositoryId)).toBeNull();
  });

  it('refuses a repository row that does not exist', async () => {
    await expect(awsHostingLookupService.organizationOf('cmnope')).rejects.toBeInstanceOf(
      HostingRepositoryNotFoundError,
    );
  });

  it("asks for the organisation's tenant account and answers it is not ready yet", async () => {
    const { organizationId } = await seedRepo('blank');
    expect(await awsHostingLookupService.ensureTenantAccount(organizationId)).toEqual({
      ready: false,
      accountId: null,
    });
    expect(await adminDb.hostingTenantAccount.count({ where: { organizationId } })).toBe(1);
  });
});

describe('githubRepositoryOwnerId', () => {
  const stubFetch = (impl: () => Promise<Response>) => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => impl());
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };

  const authorizationOf = (fetch: ReturnType<typeof stubFetch>) =>
    (fetch.mock.calls[0]![1]!.headers as Record<string, string>)['authorization'];

  it('reads the owner id by the immutable repository id, in the fallback org as before', async () => {
    const fetch = stubFetch(async () => Response.json({ owner: { id: 9002 } }));
    expect(await githubRepositoryOwnerId('7001', FALLBACK_ORG)).toBe('9002');
    expect(String(fetch.mock.calls[0]![0])).toBe('https://api.github.com/repositories/7001');
    // No target: `provisioningAuth()`, the fallback org's installation.
    expect(resolveOrgAuth).toHaveBeenCalledWith(undefined);
    expect(authorizationOf(fetch)).toBe('Bearer ghs_never');
  });

  it("reads an assigned org's repository through that org's installation, not the fallback one", async () => {
    await seedAssignedOrgAccount();
    const fetch = stubFetch(async () => Response.json({ owner: { id: 9101 } }));
    expect(await githubRepositoryOwnerId('7101', 'motir-ratelimit-a')).toBe('9101');
    expect(resolveOrgAuth).toHaveBeenCalledWith({
      org: ASSIGNED_ORG,
      installationId: ASSIGNED_INSTALLATION,
      role: 'provisioning',
    });
    expect(authorizationOf(fetch)).toBe(`Bearer ghs_${ASSIGNED_INSTALLATION}`);
  });

  it('falls back to the provisioning installation for an owner no fleet account names, or none', async () => {
    const fetch = stubFetch(async () => Response.json({ owner: { id: 9002 } }));
    expect(await githubRepositoryOwnerId('7001', 'somebody-else')).toBe('9002');
    expect(await githubRepositoryOwnerId('7001', null)).toBe('9002');
    expect(resolveOrgAuth.mock.calls).toEqual([[undefined], [undefined]]);
    expect(authorizationOf(fetch)).toBe('Bearer ghs_never');
  });

  it.each([
    ['unreachable', async () => Promise.reject(new Error('ECONNRESET'))],
    ['a refusal', async () => new Response('nope', { status: 404 })],
    ['a non-JSON body', async () => new Response('<html>', { status: 200 })],
    ['no owner id', async () => Response.json({ owner: {} })],
  ])('throws the typed error for %s, never the token', async (_, impl) => {
    stubFetch(impl);
    const error = await githubRepositoryOwnerId('7001', FALLBACK_ORG).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RepositoryOwnerIdApiError);
    expect(String((error as Error).message)).not.toContain('ghs_never');
  });
});

describe('createConfiguredAwsHostingPort', () => {
  function configured() {
    vi.stubEnv('MOTIR_HOSTING_AWS_FORWARDER_PRINCIPAL_ARN', 'arn:aws:iam::1:role/forwarder');
    vi.stubEnv('AWS_ORG_ADMIN_ROLE_ARN', 'arn:aws:iam::1:role/motir-org-admin');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    return createConfiguredAwsHostingPort('origin-key');
  }

  it('reaches the rows through the lookups: a customer is refused, a new org waits', async () => {
    const port = configured();
    const customer = await seedRepo('organization');
    await expect(
      port.ensureApp({ repositoryId: customer.repositoryId, environment: { kind: 'production' } }),
    ).rejects.toBeInstanceOf(CustomerRepositoryRefusedError);

    const motir = await seedRepo('blank');
    expect(
      await port.ensureApp({
        repositoryId: motir.repositoryId,
        environment: { kind: 'production' },
      }),
    ).toEqual({
      appRef: `mh-${motir.repositoryId}`,
      pushNamespace: `mh/${motir.repositoryId}/production`,
    });
    expect(
      await adminDb.hostingTenantAccount.count({
        where: { organizationId: motir.organizationId },
      }),
    ).toBe(1);
  });

  it('builds tenant clients for a ready account and refuses a repository with no GitHub repository before any AWS call', async () => {
    const port = configured();
    const { organizationId, repositoryId } = await seedRepo('blank');
    await withSystemContext(async (tx) => {
      await hostingTenantAccountRepository.ensureRequestedInTx(
        organizationId,
        TENANT_ACCOUNT_REGION,
        tx,
      );
      await hostingTenantAccountRepository.recordAccountInTx(
        organizationId,
        '400000000901',
        'ou-1',
        tx,
      );
      await hostingTenantAccountRepository.setStateInTx(organizationId, 'ready', tx);
    });

    await expect(
      port.ensureApp({ repositoryId, environment: { kind: 'production' } }),
    ).rejects.toBeInstanceOf(GithubRepositoryIdsMissingError);
  });
});

describe('the idle network, wired (MOTIR-13738)', () => {
  it('the configured adapter ends the idle period as it ensures the network the configured sweep reads', async () => {
    vi.stubEnv('MOTIR_HOSTING_AWS_FORWARDER_PRINCIPAL_ARN', 'arn:aws:iam::1:role/forwarder');
    vi.stubEnv('AWS_ORG_ADMIN_ROLE_ARN', 'arn:aws:iam::1:role/motir-org-admin');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ owner: { id: 9002 } })),
    );
    const accountId = '400000000902';
    const fakes = createFakeTenantClients({ accountId, region: TENANT_ACCOUNT_REGION });
    fakes.cloudformation.pollsToSettle = 0;
    setAwsTenantClientsOverrideForTests({
      clients: () => fakes,
      memberIam: () => fakes.iam,
    });
    try {
      const { organizationId, repositoryId } = await seedRepo('blank', '7002');
      await adminDb.hostingTenantAccount.create({
        data: {
          organizationId,
          awsAccountId: accountId,
          state: 'ready',
          region: TENANT_ACCOUNT_REGION,
          networkIdleSince: new Date('2026-12-01T00:00:00Z'),
          networkMissingSince: new Date('2026-12-08T00:00:00Z'),
        },
      });
      await createConfiguredAwsHostingPort('origin-key').ensurePushNamespace({
        repositoryId,
        kind: 'production',
      });
      expect(
        await adminDb.hostingTenantAccount.findUniqueOrThrow({ where: { organizationId } }),
      ).toMatchObject({ networkIdleSince: null, networkReadyAt: expect.any(Date) });
      expect(await createConfiguredTenantNetworkRemoval().read(accountId)).toEqual({
        usedBy: [],
        network: { status: 'CREATE_COMPLETE', leftBehind: [] },
      });
    } finally {
      setAwsTenantClientsOverrideForTests(null);
    }
  });
});

describe('getAwsDatabaseUsageReader', () => {
  it('reads nothing for a repository whose organisation’s tenant account is not ready yet', async () => {
    vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', '');
    vi.stubEnv('AWS_ORG_ADMIN_ROLE_ARN', 'arn:aws:iam::1:role/motir-org-admin');
    const { organizationId, repositoryId } = await seedRepo('blank');
    const since = new Date('2026-11-24T10:00:00Z');

    expect(await getAwsDatabaseUsageReader().usageSince({ repositoryId }, since)).toEqual({
      provider: 'aws',
      applicationRef: repositoryId,
      since,
      until: since,
      computeSeconds: 0,
      storageBytes: 0,
    });
    // Asking is what requests the account.
    expect(await adminDb.hostingTenantAccount.count({ where: { organizationId } })).toBe(1);
  });

  it('is one fake, measuring nothing, while the orchestrator is the fake', () => {
    vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
    expect(getAwsDatabaseUsageReader()).toBe(getAwsDatabaseUsageReader());
  });
});
