import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeDatabaseControls } from '@motir/orchestrator';
import { adminDb } from '../helpers/adminDb';

// DELETING A WORKSPACE OR AN ORGANIZATION REMOVES WHAT IT HOSTS (bug MOTIR-13739)
// over real Postgres: production apps, previews and their databases go at the
// provider before the rows that name them cascade.
//
// Every entry onto the delete is driven through its own door: the org-Admin route,
// the account erasure sweep and the organization erasure sweep. The boundaries
// faked are the ones crossed: the orchestrator's hosting and database fakes, and
// the GitHub calls that withdraw a preview credential or delete a repository.

const session = { current: null as { user: { id: string; email: string } } | null };
vi.mock('@/lib/auth', () => ({ getSession: async () => session.current }));
vi.mock('@/lib/billing/seatSync', () => ({ enqueueScaledTrackerSeatSync: vi.fn() }));
vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: vi.fn(async () => undefined) }));
const MOTIR_ORG = 'motir-projects';
vi.mock('@/lib/ciMetering/ownedOrgs', async (orig) => ({
  ...(await orig<typeof import('@/lib/ciMetering/ownedOrgs')>()),
  motirOwnedOrgLogins: vi.fn(async () => [MOTIR_ORG]),
}));

const { db } = await import('@/lib/db');
const { DELETE } = await import('@/app/api/organizations/[orgId]/workspaces/[workspaceId]/route');
const { workspacesService } = await import('@/lib/services/workspacesService');
const { workspaceHostingTeardownService } =
  await import('@/lib/services/workspaceHostingTeardownService');
const { organizationsService } = await import('@/lib/services/organizationsService');
const { organizationErasureSweepService } =
  await import('@/lib/services/organizationErasureSweepService');
const { accountErasureSweepService } = await import('@/lib/services/accountErasureSweepService');
const { hostedReleaseUsageService } = await import('@/lib/services/hostedReleaseUsageService');
const { productionUsageMeterService } = await import('@/lib/services/productionUsageMeterService');
const { previewLifecycleService } = await import('@/lib/services/previewLifecycleService');
const { repositoryActionsConfigClient } = await import('@/lib/github/repositoryActionsConfig');
const { repoDeletionClient } = await import('@/lib/github/repoDeletion');
const { hostingFakeControls, resetHostingFakes } = await import('@/lib/orchestrator/hosting');
const { getDatabasePort, resetDatabaseFakes } = await import('@/lib/orchestrator/database');
const { ensurePreviewDatabase, createPreviewBranch } =
  await import('@/lib/preview/previewDatabase');
const { SEED_SOURCE_FLY_STARTER } = await import('@/lib/projectRepos/vocabulary');
const { createTestUser } = await import('../fixtures/userFixtures');
const { createTestProject } = await import('../fixtures/projectFixtures');
const { truncateAuthTables, truncateJobRuns } = await import('../helpers/db');

type Target = 'fly' | 'serverless' | 'aws';

const databases = () =>
  getDatabasePort() as ReturnType<typeof getDatabasePort> & FakeDatabaseControls;
/** Every provider app destroyed on a target, in order. */
const destroyed = (target: Target) =>
  hostingFakeControls(target)
    .calls.filter((call) => call.operation === 'destroyApp')
    .map((call) => call.appRef);

interface Tenant {
  owner: { id: string; email: string };
  organizationId: string;
  workspaceId: string;
  projectId: string;
}

let t: Tenant;
let seq = 0;

/** A second workspace in the org, which survives as the control. */
async function addWorkspace(tenant: Tenant, name: string): Promise<Tenant> {
  const { workspace } = await workspacesService.createWorkspace({
    name,
    ownerUserId: tenant.owner.id,
    organizationId: tenant.organizationId,
  });
  const project = await createTestProject({
    workspaceId: workspace.id,
    actorUserId: tenant.owner.id,
    identifier: `W${(seq += 1)}`,
  });
  return { ...tenant, workspaceId: workspace.id, projectId: project.id };
}

async function makeTenant(): Promise<Tenant> {
  const owner = await createTestUser();
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Acme',
    ownerUserId: owner.id,
  });
  const project = await createTestProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    identifier: `W${(seq += 1)}`,
  });
  return {
    owner,
    organizationId: workspace.organizationId,
    workspaceId: workspace.id,
    projectId: project.id,
  };
}

/** A repository Motir hosts, as the creation primitive leaves it. */
async function hostedRepo(tenant: Tenant, target: Target, name = `shop-${(seq += 1)}`) {
  const inst = await adminDb.githubInstallation.upsert({
    where: { installationId: '556677' },
    create: {
      installationId: '556677',
      workspaceId: null,
      accountLogin: MOTIR_ORG,
      accountType: 'Organization',
    },
    update: {},
  });
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: tenant.workspaceId,
      organizationId: tenant.organizationId,
      repoId: `host-${name}`,
      owner: MOTIR_ORG,
      name,
      defaultBranch: 'main',
      archived: false,
    },
  });
  const row = await adminDb.projectRepo.create({
    data: {
      workspaceId: tenant.workspaceId,
      projectId: tenant.projectId,
      role: 'web',
      name,
      seedSource: SEED_SOURCE_FLY_STARTER,
      state: 'created',
      githubRepoId: mirror.id,
      hostingTarget: target,
      position: 'a0',
    },
  });
  return { row, mirror };
}

/** Production as a first release leaves it: an app, its database, a live release. */
async function production(
  tenant: Tenant,
  rowId: string,
  target: Target,
  over: { state?: 'live' | 'grace' | 'handing_over' | 'handed_over' } = {},
) {
  const { appRef } = await hostingFakeControls(target).ensureApp({
    repositoryId: rowId,
    environment: { kind: 'production' },
  });
  const databaseProjectId =
    target === 'aws'
      ? null
      : (await databases().createDatabase({ applicationRef: rowId })).handle.databaseRef;
  const app = await adminDb.hostedApplication.create({
    data: {
      workspaceId: tenant.workspaceId,
      projectId: tenant.projectId,
      projectRepositoryId: rowId,
      target,
      slug: `app-${rowId.slice(-6)}`,
      productionAppName: appRef,
      databaseProjectId,
      state: over.state ?? 'live',
    },
  });
  const release = await adminDb.hostedRelease.create({
    data: {
      workspaceId: tenant.workspaceId,
      applicationId: app.id,
      commitSha: 'abc123',
      cause: 'merge',
      state: 'live',
      liveAt: new Date(),
    },
  });
  await adminDb.hostedApplication.update({
    where: { id: app.id },
    data: { currentReleaseId: release.id },
  });
  return { appId: app.id, appRef, releaseId: release.id };
}

/** Previews switched on, with one pull request's preview running on its branch. */
async function previews(
  tenant: Tenant,
  repo: Awaited<ReturnType<typeof hostedRepo>>,
  target: Target,
) {
  const hosting = hostingFakeControls(target);
  const { pushNamespace } = await hosting.ensurePushNamespace({
    repositoryId: repo.row.id,
    kind: 'preview',
  });
  await adminDb.projectRepo.update({
    where: { id: repo.row.id },
    data: { previewPushNamespace: pushNamespace, previewEnabledAt: new Date() },
  });
  const { appRef } = await hosting.ensureApp({
    repositoryId: repo.row.id,
    environment: { kind: 'preview', pullRequest: 7 },
  });
  const database = await ensurePreviewDatabase(repo.row.id);
  const branch = await createPreviewBranch(database, 7);
  const preview = await adminDb.previewDeployment.create({
    data: {
      workspaceId: tenant.workspaceId,
      repoId: repo.mirror.id,
      pullRequestNumber: 7,
      headSha: 'def',
      host: `pr-7--${repo.row.id}.preview.motir.site`,
      state: 'ready',
      flyAppName: appRef,
      neonProjectId: database.databaseRef,
      neonBranchId: branch.branch.branchRef,
    },
  });
  return { appRef, pushNamespace, previewId: preview.id };
}

async function remove(tenant: Tenant, as: { id: string; email: string } = tenant.owner) {
  session.current = { user: { id: as.id, email: as.email } };
  const res = await DELETE(new Request('http://test', { method: 'DELETE' }), {
    params: Promise.resolve({ orgId: tenant.organizationId, workspaceId: tenant.workspaceId }),
  });
  return { status: res.status, body: (await res.json()) as { code?: string; error?: string } };
}

const workspaceExists = async (id: string) =>
  (await adminDb.workspace.count({ where: { id } })) === 1;

async function tenantAccount(state: string) {
  await adminDb.hostingTenantAccount.create({
    data: {
      organizationId: t.organizationId,
      state,
      awsAccountId: '123456789012',
      region: 'us-east-1',
    },
  });
}

async function eraseOrganization(tenant: Tenant) {
  await adminDb.organizationDeletionRequest.create({
    data: {
      organizationId: tenant.organizationId,
      requestedByUserId: tenant.owner.id,
      erasureDueAt: new Date(Date.now() - 86_400_000),
    },
  });
}

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  resetHostingFakes();
  resetDatabaseFakes();
  vi.spyOn(hostedReleaseUsageService, 'settleReleaseUsage').mockResolvedValue({
    outcome: 'settled',
    seconds: 60,
  });
  vi.spyOn(productionUsageMeterService, 'accrueOutgoingRelease').mockResolvedValue({
    outcome: 'accrued',
    slices: 0,
  });
  vi.spyOn(repositoryActionsConfigClient, 'deleteSecret').mockResolvedValue(undefined as never);
  vi.spyOn(repositoryActionsConfigClient, 'deleteVariable').mockResolvedValue(undefined as never);
  // The workspace's hosted repositories go after its hosting (MOTIR-13741).
  vi.spyOn(repoDeletionClient, 'deleteRepo').mockResolvedValue('deleted');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  t = await makeTenant();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await truncateJobRuns();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('removing a workspace removes what it hosts first', () => {
  it.each(['fly', 'serverless', 'aws'] as const)(
    'destroys the production app and its database on %s, settling its usage',
    async (target) => {
      const { row } = await hostedRepo(t, target);
      const { appRef, releaseId } = await production(t, row.id, target);
      const deleteDatabase = vi.spyOn(databases(), 'deleteDatabase');

      expect((await remove(t)).status).toBe(200);

      expect(destroyed(target)).toEqual([appRef]);
      // On AWS the database is part of the app's own stack.
      expect(deleteDatabase).toHaveBeenCalledTimes(target === 'aws' ? 0 : 1);
      expect(databases().databases()).toEqual([]);
      expect(hostedReleaseUsageService.settleReleaseUsage).toHaveBeenCalledWith(releaseId);
      expect(productionUsageMeterService.accrueOutgoingRelease).toHaveBeenCalledWith(releaseId, {
        chargeNow: true,
      });
      expect(await workspaceExists(t.workspaceId)).toBe(false);
    },
  );

  it.each(['fly', 'serverless'] as const)(
    'destroys the preview apps, the preview database and the credential on %s',
    async (target) => {
      const repo = await hostedRepo(t, target);
      const { appRef, pushNamespace } = await previews(t, repo, target);

      expect((await remove(t)).status).toBe(200);

      // On Fly the push namespace is itself an app, destroyed with the previews.
      expect(destroyed(target)).toEqual(target === 'fly' ? [appRef, pushNamespace] : [appRef]);
      expect(databases().databases()).toEqual([]);
      expect(repositoryActionsConfigClient.deleteSecret).toHaveBeenCalledTimes(1);
      expect(await workspaceExists(t.workspaceId)).toBe(false);
    },
  );

  it('destroys an app and an image app whose repository is already gone from GitHub', async () => {
    const repo = await hostedRepo(t, 'fly');
    const { pushNamespace } = await previews(t, repo, 'fly');
    await adminDb.githubRepo.delete({ where: { id: repo.mirror.id } });

    expect((await remove(t)).status).toBe(200);

    expect(destroyed('fly')).toEqual([pushNamespace]);
    expect(databases().databases()).toEqual([]);
    expect(repositoryActionsConfigClient.deleteSecret).not.toHaveBeenCalled();
  });

  it('does not touch the settings of a repository its owner took over', async () => {
    const repo = await hostedRepo(t, 'fly');
    const { appRef } = await previews(t, repo, 'fly');
    await adminDb.projectRepo.update({
      where: { id: repo.row.id },
      data: { takeoverState: 'done' },
    });

    expect((await remove(t)).status).toBe(200);
    expect(destroyed('fly')).toContain(appRef);
    expect(repositoryActionsConfigClient.deleteSecret).not.toHaveBeenCalled();
  });

  it('makes no provider call for a workspace that hosts nothing', async () => {
    await hostedRepo(t, 'fly');
    expect((await remove(t)).status).toBe(200);
    expect(hostingFakeControls('fly').calls).toEqual([]);
    expect(await workspaceExists(t.workspaceId)).toBe(false);
  });

  it('leaves another workspace’s app running', async () => {
    const other = await addWorkspace(t, 'Other');
    const { row } = await hostedRepo(other, 'fly');
    const { appRef } = await production(other, row.id, 'fly');

    expect((await remove(t)).status).toBe(200);
    expect(hostingFakeControls('fly').app(appRef)).toBeDefined();
  });

  it('tears down an app in its grace window, which still runs at Motir’s provider', async () => {
    const { row } = await hostedRepo(t, 'fly');
    const { appRef } = await production(t, row.id, 'fly', { state: 'grace' });
    expect((await remove(t)).status).toBe(200);
    expect(destroyed('fly')).toEqual([appRef]);
  });

  it('calls no provider for someone who may not remove the workspace', async () => {
    const { row } = await hostedRepo(t, 'fly');
    const { appRef } = await production(t, row.id, 'fly');
    const member = await createTestUser();
    await organizationsService.addMember({
      organizationId: t.organizationId,
      userId: member.id,
      role: 'member',
      actorUserId: t.owner.id,
    });

    expect((await remove(t, member)).status).toBe(403);
    expect(destroyed('fly')).toEqual([]);
    expect(hostingFakeControls('fly').app(appRef)).toBeDefined();
  });
});

describe('a provider that fails keeps the workspace, and a retry finishes', () => {
  it('stops at a failed app, reports it without the provider’s words, then finishes', async () => {
    const first = await hostedRepo(t, 'fly');
    const second = await hostedRepo(t, 'serverless');
    const one = await production(t, first.row.id, 'fly');
    const two = await production(t, second.row.id, 'serverless');
    hostingFakeControls('serverless').failNext('destroyApp', 'secret provider body');

    const failed = await remove(t);
    expect(failed.status).toBe(502);
    expect(failed.body.code).toBe('WORKSPACE_HOSTING_TEARDOWN_UNFINISHED');
    expect(failed.body.error).toContain('the workspace was kept');
    expect(failed.body.error).not.toContain('secret provider body');
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect(
      await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: two.appId } }),
    ).toMatchObject({ productionAppName: two.appRef });

    expect((await remove(t)).status).toBe(200);
    expect(destroyed('fly')).toEqual([one.appRef]);
    expect(hostedReleaseUsageService.settleReleaseUsage).toHaveBeenCalledTimes(3);
    expect(hostingFakeControls('serverless').app(two.appRef)).toBeUndefined();
    expect(await workspaceExists(t.workspaceId)).toBe(false);
  });

  it('does not destroy the app again when only its database failed', async () => {
    const { row } = await hostedRepo(t, 'fly');
    const { appRef } = await production(t, row.id, 'fly');
    vi.spyOn(databases(), 'deleteDatabase').mockRejectedValueOnce('neon is down');

    expect((await remove(t)).status).toBe(502);
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect((await remove(t)).status).toBe(200);
    expect(destroyed('fly')).toEqual([appRef]);
    expect(databases().databases()).toEqual([]);
  });

  it('still names the preview image app on the retry after a preview failed', async () => {
    const repo = await hostedRepo(t, 'fly');
    const { appRef, pushNamespace } = await previews(t, repo, 'fly');
    hostingFakeControls('fly').failNext('destroyApp');

    expect((await remove(t)).status).toBe(502);
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect((await remove(t)).status).toBe(200);
    expect(destroyed('fly')).toEqual([appRef, appRef, pushNamespace]);
    expect(databases().databases()).toEqual([]);
  });

  it('does not touch finished previews again when production fails after them', async () => {
    const repo = await hostedRepo(t, 'fly');
    await previews(t, repo, 'fly');
    await production(t, repo.row.id, 'fly');
    const teardown = vi.spyOn(previewLifecycleService, 'teardownRepository');
    const deleteDatabase = databases().deleteDatabase.bind(databases());
    // The preview database goes; the production one, after it, fails once.
    vi.spyOn(databases(), 'deleteDatabase')
      .mockImplementationOnce(deleteDatabase)
      .mockRejectedValueOnce(new Error('neon is down'));

    expect((await remove(t)).status).toBe(502);
    expect((await remove(t)).status).toBe(200);
    expect(teardown).toHaveBeenCalledTimes(1);
  });
});

describe('what a delete must not cut across', () => {
  it('leaves an application its owner already took over running, and never calls it', async () => {
    const { row } = await hostedRepo(t, 'aws');
    const { appRef } = await production(t, row.id, 'aws', { state: 'handed_over' });
    await tenantAccount('handed_over');

    expect((await remove(t)).status).toBe(200);
    expect(destroyed('aws')).toEqual([]);
    expect(hostingFakeControls('aws').app(appRef)).toBeDefined();
    expect(await workspaceExists(t.workspaceId)).toBe(false);
  });

  it.each(['handing_over', 'awaiting_standalone', 'removing'])(
    'refuses while the AWS account is %s, before any provider call',
    async (state) => {
      const { row } = await hostedRepo(t, 'aws');
      await production(t, row.id, 'aws');
      await tenantAccount(state);

      const refused = await remove(t);
      expect(refused).toMatchObject({ status: 409, body: { code: 'WORKSPACE_HOSTING_BUSY' } });
      expect(refused.body.error).toContain('handed over');
      expect(destroyed('aws')).toEqual([]);
      expect(await workspaceExists(t.workspaceId)).toBe(true);
    },
  );

  it('refuses AWS previews in a leaving account too', async () => {
    const { row } = await hostedRepo(t, 'aws');
    await adminDb.projectRepo.update({
      where: { id: row.id },
      data: { previewPushNamespace: 'ns', previewEnabledAt: new Date() },
    });
    await tenantAccount('handing_over');
    expect((await remove(t)).status).toBe(409);
  });

  it('refuses while a release is running', async () => {
    const { row } = await hostedRepo(t, 'fly');
    const { appId } = await production(t, row.id, 'fly');
    await adminDb.hostedRelease.create({
      data: {
        workspaceId: t.workspaceId,
        applicationId: appId,
        commitSha: 'next',
        cause: 'merge',
        state: 'releasing',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const refused = await remove(t);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('being released');
    expect(destroyed('fly')).toEqual([]);
  });

  it('keeps the workspace when an app starts between the teardown and the delete', async () => {
    const { row } = await hostedRepo(t, 'fly');
    const { appId } = await production(t, row.id, 'fly');
    const tearDown = workspaceHostingTeardownService.tearDownWorkspace.bind(
      workspaceHostingTeardownService,
    );
    vi.spyOn(workspaceHostingTeardownService, 'tearDownWorkspace').mockImplementationOnce(
      async (id) => {
        await tearDown(id);
        await adminDb.hostedApplication.update({
          where: { id: appId },
          data: { productionAppName: 'mh-back' },
        });
      },
    );

    const refused = await remove(t);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('started again');
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect((await remove(t)).status).toBe(200);
    expect(destroyed('fly')).toContain('mh-back');
  });

  it('surfaces a database error in the release check as itself', async () => {
    const { hostedReleaseLeaseService } = await import('@/lib/services/hostedReleaseLeaseService');
    const { row } = await hostedRepo(t, 'fly');
    await production(t, row.id, 'fly');
    vi.spyOn(hostedReleaseLeaseService, 'refuseInFlight').mockRejectedValue(new Error('db gone'));
    await expect(workspaceHostingTeardownService.tearDownWorkspace(t.workspaceId)).rejects.toThrow(
      'db gone',
    );
  });

  it('has nothing to do for a workspace that is already gone', async () => {
    await expect(
      workspaceHostingTeardownService.tearDownWorkspace('no-such-workspace'),
    ).resolves.toBeUndefined();
  });
});

describe('the erasure sweeps', () => {
  /** The organization sweep with its hosting and workspace steps live. */
  const deps = () => ({
    tearDownHosting: vi.fn((id: string) =>
      workspaceHostingTeardownService.tearDownOrganization(id),
    ),
    offboardGit: vi.fn(async (_id: string): Promise<unknown> => ({})),
    deleteWorkspace: vi.fn(
      (input: Parameters<typeof workspacesService.deleteWorkspaceForOrganizationErasure>[0]) =>
        workspacesService.deleteWorkspaceForOrganizationErasure(input),
    ),
    offboardAi: vi.fn(async (): Promise<unknown> => ({})),
    offboardGateway: vi.fn(async (): Promise<unknown> => ({})),
    markClosing: vi.fn(async (): Promise<unknown> => ({})),
    notifyErased: vi.fn(async () => undefined),
  });

  it('the organization sweep removes every workspace’s hosting before Git, and resumes a failure', async () => {
    const other = await addWorkspace(t, 'Other');
    const one = await hostedRepo(t, 'fly');
    const two = await hostedRepo(other, 'serverless');
    const a = await production(t, one.row.id, 'fly');
    const p = await previews(other, two, 'serverless');
    await eraseOrganization(t);
    hostingFakeControls('serverless').failNext('destroyApp', 'aws 503');

    const first = deps();
    expect(await organizationErasureSweepService.runDue(new Date(), first)).toMatchObject({
      erased: 0,
      failed: 1,
    });
    const request = () => adminDb.organizationDeletionRequest.findFirstOrThrow();
    expect((await request()).lastError).toMatch(/^hosting: .*previews step/);
    expect(first.offboardGit).not.toHaveBeenCalled();
    expect(await workspaceExists(t.workspaceId)).toBe(true);

    const second = deps();
    second.offboardGit.mockImplementation(async () => {
      expect(hostingFakeControls('fly').app(a.appRef)).toBeUndefined();
      expect(hostingFakeControls('serverless').app(p.appRef)).toBeUndefined();
      return {};
    });
    expect(await organizationErasureSweepService.runDue(new Date(), second)).toMatchObject({
      erased: 1,
      failed: 0,
    });
    expect(second.offboardGit).toHaveBeenCalledTimes(1);
    expect(destroyed('fly')).toEqual([a.appRef]);
    expect(databases().databases()).toEqual([]);
    expect(await request()).toMatchObject({ status: 'erased', lastError: null });
  });

  it('a request already past Git still cannot erase a workspace whose app is running', async () => {
    const { row } = await hostedRepo(t, 'fly');
    const { appRef } = await production(t, row.id, 'fly');
    await eraseOrganization(t);
    await adminDb.organizationDeletionRequest.updateMany({
      data: { status: 'erasing', erasureStep: 'git' },
    });
    hostingFakeControls('fly').failNext('destroyApp');

    expect(await organizationErasureSweepService.runDue(new Date(), deps())).toMatchObject({
      erased: 0,
      failed: 1,
    });
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect(await organizationErasureSweepService.runDue(new Date(), deps())).toMatchObject({
      erased: 1,
    });
    expect(hostingFakeControls('fly').app(appRef)).toBeUndefined();
  });

  it('the account sweep removes the hosting of a workspace only that person is in', async () => {
    const { row } = await hostedRepo(t, 'fly');
    const { appRef } = await production(t, row.id, 'fly');
    const past = new Date(Date.now() - 86_400_000);
    await adminDb.accountDeletionRequest.create({
      data: { userId: t.owner.id, requestedAt: past, erasureDueAt: past },
    });
    hostingFakeControls('fly').failNext('destroyApp');

    await accountErasureSweepService.sweep();
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect(await adminDb.hostedApplication.count()).toBe(1);

    await accountErasureSweepService.sweep();
    expect(hostingFakeControls('fly').app(appRef)).toBeUndefined();
    expect(await workspaceExists(t.workspaceId)).toBe(false);
  });

  it('the account sweep records a provider that keeps failing, and still finishes weeks later', async () => {
    const { row } = await hostedRepo(t, 'fly');
    const { appRef } = await production(t, row.id, 'fly');
    const past = new Date(Date.now() - 86_400_000);
    await adminDb.accountDeletionRequest.create({
      data: { userId: t.owner.id, requestedAt: past, erasureDueAt: past },
    });
    const start = Date.now();
    const day = (n: number) => new Date(start + n * 86_400_000);
    const request = () => adminDb.accountDeletionRequest.findFirstOrThrow();

    for (const n of [0, 6, 8, 30]) {
      hostingFakeControls('fly').failNext('destroyApp', 'fly 503');
      expect(await accountErasureSweepService.sweep(day(n))).toMatchObject({
        scanned: 1,
        failed: 1,
      });
      expect(await request()).toMatchObject({
        status: 'completed',
        lastError: expect.stringContaining(t.workspaceId),
      });
    }
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect(await adminDb.workspaceMembership.count({ where: { userId: t.owner.id } })).toBe(1);

    expect(await accountErasureSweepService.sweep(day(31))).toMatchObject({
      resumed: 1,
      workspacesDeleted: 1,
      failed: 0,
    });
    expect(hostingFakeControls('fly').app(appRef)).toBeUndefined();
    expect(await workspaceExists(t.workspaceId)).toBe(false);
    expect(await adminDb.workspaceMembership.count({ where: { userId: t.owner.id } })).toBe(0);
    expect(await request()).toMatchObject({ status: 'completed', lastError: null });
    // Finished and past the crash window: nothing brings it back.
    expect((await accountErasureSweepService.sweep(day(32))).scanned).toBe(0);
  });
});
