import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { adminDb } from '../helpers/adminDb';

// DELETING A WORKSPACE DELETES THE GITHUB REPOSITORIES MOTIR HOSTS FOR IT (bug
// MOTIR-13741) over real Postgres. Both doors that used to skip them are driven: the
// org-Admin route and the account erasure sweep. The boundary faked is GitHub's.

const session = { current: null as { user: { id: string; email: string } } | null };
vi.mock('@/lib/auth', () => ({ getSession: async () => session.current }));
vi.mock('@/lib/billing/seatSync', () => ({ enqueueScaledTrackerSeatSync: vi.fn() }));
vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: vi.fn(async () => undefined) }));
const MOTIR_ORG = 'motir-projects';
const SHARD_ORG = 'motir-shard';
const owned = vi.hoisted(() => ({ logins: [] as string[] }));
vi.mock('@/lib/ciMetering/ownedOrgs', async (orig) => ({
  ...(await orig<typeof import('@/lib/ciMetering/ownedOrgs')>()),
  motirOwnedOrgLogins: vi.fn(async () => owned.logins),
  ownedOrgTargetFor: vi.fn(async (owner: string) =>
    owner === 'motir-shard'
      ? { org: owner, installationId: 'shard-inst', role: 'provisioning' }
      : undefined,
  ),
}));

const { db } = await import('@/lib/db');
const { DELETE } = await import('@/app/api/organizations/[orgId]/workspaces/[workspaceId]/route');
const { workspacesService } = await import('@/lib/services/workspacesService');
const { workspaceHostedRepositoryService } =
  await import('@/lib/services/workspaceHostedRepositoryService');
const { workspaceHostingTeardownService } =
  await import('@/lib/services/workspaceHostingTeardownService');
const { organizationsService } = await import('@/lib/services/organizationsService');
const { accountErasureSweepService } = await import('@/lib/services/accountErasureSweepService');
const { repoDeletionClient, RepoDeletionError } = await import('@/lib/github/repoDeletion');
const { SEED_SOURCE_FLY_STARTER } = await import('@/lib/projectRepos/vocabulary');
const { createTestUser } = await import('../fixtures/userFixtures');
const { createTestProject } = await import('../fixtures/projectFixtures');
const { truncateAuthTables, truncateJobRuns } = await import('../helpers/db');

interface Tenant {
  owner: { id: string; email: string };
  organizationId: string;
  workspaceId: string;
  projectId: string;
}

const PROVISIONING = '556677';
let t: Tenant;
let seq = 0;
let deleteRepo: MockInstance<typeof repoDeletionClient.deleteRepo>;

async function addWorkspace(owner: Tenant['owner'], organizationId?: string): Promise<Tenant> {
  const { workspace } = await workspacesService.createWorkspace({
    name: `Acme ${(seq += 1)}`,
    ownerUserId: owner.id,
    organizationId,
  });
  const project = await createTestProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    identifier: `R${seq}`,
  });
  return {
    owner,
    organizationId: workspace.organizationId,
    workspaceId: workspace.id,
    projectId: project.id,
  };
}

async function mirror(tenant: Tenant, name: string, owner = MOTIR_ORG, over: object = {}) {
  const inst = await adminDb.githubInstallation.upsert({
    where: { installationId: PROVISIONING },
    create: {
      installationId: PROVISIONING,
      workspaceId: null,
      accountLogin: MOTIR_ORG,
      accountType: 'Organization',
    },
    update: {},
  });
  return adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: tenant.workspaceId,
      organizationId: tenant.organizationId,
      repoId: `host-${name}`,
      owner,
      name,
      defaultBranch: 'main',
      ...over,
    },
  });
}

/** A project's row on a repository. */
async function use(tenant: Tenant, githubRepoId: string, over: object = {}) {
  return adminDb.projectRepo.create({
    data: {
      workspaceId: tenant.workspaceId,
      projectId: tenant.projectId,
      role: 'web',
      name: `repo-${(seq += 1)}`,
      seedSource: SEED_SOURCE_FLY_STARTER,
      state: 'created',
      githubRepoId,
      position: 'a0',
      ...over,
    },
  });
}

async function remove(tenant: Tenant, as: Tenant['owner'] = tenant.owner) {
  session.current = { user: { id: as.id, email: as.email } };
  const res = await DELETE(new Request('http://test', { method: 'DELETE' }), {
    params: Promise.resolve({ orgId: tenant.organizationId, workspaceId: tenant.workspaceId }),
  });
  return { status: res.status, body: (await res.json()) as { code?: string; error?: string } };
}

const workspaceExists = async (id: string) =>
  (await adminDb.workspace.count({ where: { id } })) === 1;
const deleted = () => deleteRepo.mock.calls.map(([input]) => input.repo);

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  await adminDb.githubInstallation.deleteMany({});
  owned.logins = [MOTIR_ORG, SHARD_ORG];
  deleteRepo = vi.spyOn(repoDeletionClient, 'deleteRepo').mockResolvedValue('deleted');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  t = await addWorkspace(await createTestUser());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await truncateJobRuns();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('removing a workspace deletes the repositories Motir hosts for it', () => {
  it('deletes each through the installation it lives in, before the workspace row goes', async () => {
    const a = await mirror(t, 'a-shop');
    await use(t, a.id);
    await mirror(t, 'b-shard', SHARD_ORG);
    // No project holds this one any more, but it may still exist on GitHub.
    await mirror(t, 'c-retired', 'Motir-Projects', { retiredAt: new Date() });
    deleteRepo.mockImplementation(async () => {
      expect(await workspaceExists(t.workspaceId)).toBe(true);
      return 'deleted';
    });

    expect((await remove(t)).status).toBe(200);

    expect(deleteRepo.mock.calls.map(([input]) => input)).toEqual([
      { installationId: PROVISIONING, owner: 'Motir-Projects', repo: 'c-retired' },
      { installationId: PROVISIONING, owner: MOTIR_ORG, repo: 'a-shop' },
      { installationId: 'shard-inst', owner: SHARD_ORG, repo: 'b-shard' },
    ]);
    expect(await workspaceExists(t.workspaceId)).toBe(false);
  });

  it('counts a repository already gone from GitHub as done', async () => {
    await mirror(t, 'gone');
    deleteRepo.mockResolvedValue('absent');
    expect((await remove(t)).status).toBe(200);
    expect(await workspaceExists(t.workspaceId)).toBe(false);
  });

  it('removes the hosting first, while the repository is still there', async () => {
    await mirror(t, 'shop');
    const hosting = vi.spyOn(workspaceHostingTeardownService, 'tearDownWorkspace');
    expect((await remove(t)).status).toBe(200);
    expect(hosting.mock.invocationCallOrder[0]!).toBeLessThan(
      deleteRepo.mock.invocationCallOrder[0]!,
    );
  });

  it('never deletes a repository the customer connected', async () => {
    const theirs = await mirror(t, 'product', 'acme');
    await use(t, theirs.id, { state: 'connected' });
    expect((await remove(t)).status).toBe(200);
    expect(deleted()).toEqual([]);
  });

  it('deletes nothing on a deployment that hosts nothing', async () => {
    owned.logins = [];
    await mirror(t, 'looks-hosted');
    expect((await remove(t)).status).toBe(200);
    expect(deleted()).toEqual([]);
  });

  it.each([
    { takeoverState: 'awaiting_reinstall' },
    { takeoverState: 'done' },
    { takeoverState: 'failed', takeoverTransferredAt: new Date() },
  ])('never deletes one its owner took over: %o', async (takeover) => {
    // The mirror still names Motir's organisation: the transfer's delivery is late.
    const moved = await mirror(t, 'moved');
    await use(t, moved.id, takeover);
    expect((await remove(t)).status).toBe(200);
    expect(deleted()).toEqual([]);
    expect(await workspaceExists(t.workspaceId)).toBe(false);
  });

  it('still deletes one whose takeover never transferred it', async () => {
    const kept = await mirror(t, 'kept');
    await use(t, kept.id, { takeoverState: 'failed' });
    expect((await remove(t)).status).toBe(200);
    expect(deleted()).toEqual(['kept']);
  });

  it('calls GitHub for nobody who may not remove the workspace', async () => {
    await mirror(t, 'shop');
    const member = await createTestUser();
    await organizationsService.addMember({
      organizationId: t.organizationId,
      userId: member.id,
      role: 'member',
      actorUserId: t.owner.id,
    });
    expect((await remove(t, member)).status).toBe(403);
    expect(deleted()).toEqual([]);
  });
});

describe('a repository another workspace uses', () => {
  it('is kept with its record, and goes when its last workspace does', async () => {
    const other = await addWorkspace(t.owner, t.organizationId);
    const shared = await mirror(t, 'shared');
    await mirror(t, 'only-mine');
    await use(t, shared.id);
    const theirs = await use(other, shared.id);

    expect((await remove(t)).status).toBe(200);
    expect(deleted()).toEqual(['only-mine']);
    expect(await adminDb.githubRepo.findUnique({ where: { id: shared.id } })).toMatchObject({
      workspaceId: other.workspaceId,
      organizationId: t.organizationId,
    });
    expect(await adminDb.projectRepo.findUnique({ where: { id: theirs.id } })).toMatchObject({
      githubRepoId: shared.id,
    });

    expect((await remove(other)).status).toBe(200);
    expect(deleted()).toEqual(['only-mine', 'shared']);
  });

  /** A repository of `t` claimed by a running index run of `t`. */
  async function mirrorBeingIndexed() {
    const shared = await mirror(t, 'a-shared');
    const run = await adminDb.jobRun.create({
      data: {
        workspaceId: t.workspaceId,
        functionId: 'system.code-graph-index',
        eventName: 'system.code-graph-index',
        eventId: 'evt-shared',
        lane: 'engine',
        attempt: 1,
        status: 'running',
        startedAt: new Date(),
      },
    });
    await adminDb.githubRepo.update({ where: { id: shared.id }, data: { indexingRunId: run.id } });
    return { shared, run };
  }

  // `job_run` cascades with the workspace, so a claim left on the row would name a run
  // that is gone and the catch-up sweep would never send the index again.
  it('keeps the index it is still owed when its workspace goes', async () => {
    const other = await addWorkspace(t.owner, t.organizationId);
    const { shared } = await mirrorBeingIndexed();
    await use(other, shared.id);

    expect((await remove(t)).status).toBe(200);

    expect(await adminDb.githubRepo.findUnique({ where: { id: shared.id } })).toMatchObject({
      workspaceId: other.workspaceId,
      indexingRunId: null,
      indexRetryDispatchedAt: expect.any(Date),
    });
  });

  it('keeps the claim of a run still working when the delete then fails', async () => {
    const other = await addWorkspace(t.owner, t.organizationId);
    const { shared, run } = await mirrorBeingIndexed();
    await use(other, shared.id);
    await mirror(t, 'b-mine');
    deleteRepo.mockRejectedValueOnce(new RepoDeletionError(500, 'down'));

    expect((await remove(t)).status).toBe(502);

    expect(await adminDb.jobRun.count({ where: { id: run.id, status: 'running' } })).toBe(1);
    expect(await adminDb.githubRepo.findUnique({ where: { id: shared.id } })).toMatchObject({
      workspaceId: other.workspaceId,
      indexingRunId: run.id,
      indexRetryDispatchedAt: null,
    });
  });

  it('leaves another workspace’s own repositories alone', async () => {
    const other = await addWorkspace(t.owner, t.organizationId);
    const theirs = await mirror(other, 'theirs');
    await use(t, theirs.id);
    expect((await remove(t)).status).toBe(200);
    expect(deleted()).toEqual([]);
    expect(await adminDb.githubRepo.count({ where: { id: theirs.id } })).toBe(1);
  });
});

describe('a delete that cannot finish keeps the workspace', () => {
  it('stops at the repository GitHub refused, and a retry deletes only what is left', async () => {
    await mirror(t, 'a-first');
    await mirror(t, 'b-second');
    deleteRepo
      .mockResolvedValueOnce('deleted')
      .mockRejectedValueOnce(new RepoDeletionError(500, 'secret github body'));

    const failed = await remove(t);
    expect(failed).toMatchObject({
      status: 502,
      body: { code: 'WORKSPACE_HOSTING_TEARDOWN_UNFINISHED' },
    });
    expect(failed.body.error).not.toContain('secret github body');
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect((await adminDb.githubRepo.findMany()).map((r) => r.name)).toEqual(['b-second']);

    expect((await remove(t)).status).toBe(200);
    expect(deleted()).toEqual(['a-first', 'b-second', 'b-second']);
    expect(await workspaceExists(t.workspaceId)).toBe(false);
  });

  it('names the step for a failure that is not an Error', async () => {
    await mirror(t, 'shop');
    deleteRepo.mockRejectedValueOnce('down');
    await expect(
      workspaceHostedRepositoryService.deleteForWorkspace(t.workspaceId),
    ).rejects.toMatchObject({ step: 'repositories', detail: 'unknown' });
  });

  it('keeps the workspace when a repository appears between the read and the delete', async () => {
    const run = workspaceHostedRepositoryService.deleteForWorkspace.bind(
      workspaceHostedRepositoryService,
    );
    vi.spyOn(workspaceHostedRepositoryService, 'deleteForWorkspace').mockImplementationOnce(
      async (id) => {
        const owners = await run(id);
        await mirror(t, 'late');
        return owners;
      },
    );
    expect(await remove(t)).toMatchObject({
      status: 409,
      body: { code: 'WORKSPACE_HOSTING_BUSY' },
    });
    expect(await workspaceExists(t.workspaceId)).toBe(true);
    expect((await remove(t)).status).toBe(200);
    expect(deleted()).toEqual(['late']);
  });
});

describe('the count the remove dialog states', () => {
  /** What the org Workspaces list says of each workspace, as its owner reads it. */
  async function counts(tenant: Tenant = t): Promise<Record<string, number>> {
    const page = await workspacesService.listOrganizationWorkspaces({
      organizationId: tenant.organizationId,
      actorUserId: tenant.owner.id,
    });
    return Object.fromEntries(page.workspaces.map((w) => [w.id, w.hostedRepoCount]));
  }

  it('is the number the delete then removes, whatever else the workspace holds', async () => {
    const other = await addWorkspace(t.owner, t.organizationId);
    const linked = await mirror(t, 'linked');
    await use(t, linked.id);
    await mirror(t, 'shard', SHARD_ORG);
    await mirror(t, 'retired', MOTIR_ORG, { retiredAt: new Date() });
    // None of these three goes: connected, taken over, used by another workspace.
    await mirror(t, 'product', 'acme');
    const moved = await mirror(t, 'moved');
    await use(t, moved.id, { takeoverState: 'done' });
    const shared = await mirror(t, 'shared');
    await use(t, shared.id);
    await use(other, shared.id);

    expect(await counts()).toEqual({ [t.workspaceId]: 3, [other.workspaceId]: 0 });

    expect((await remove(t)).status).toBe(200);
    expect(deleted().sort()).toEqual(['linked', 'retired', 'shard']);
    // The shared one is the other workspace's to delete now.
    expect(await counts(other)).toEqual({ [other.workspaceId]: 1 });
  });

  it('counts two mirrors of one repository once', async () => {
    const first = await mirror(t, 'twice');
    const second = await adminDb.githubInstallation.create({
      data: {
        installationId: '998877',
        workspaceId: null,
        accountLogin: SHARD_ORG,
        accountType: 'Organization',
      },
    });
    await mirror(t, 'twice', MOTIR_ORG, { installationId: second.id, repoId: first.repoId });
    expect(await counts()).toEqual({ [t.workspaceId]: 1 });
  });

  it('is zero with nothing hosted, and on a deployment that hosts nothing', async () => {
    await mirror(t, 'product', 'acme');
    expect(await counts()).toEqual({ [t.workspaceId]: 0 });
    await mirror(t, 'looks-hosted');
    owned.logins = [];
    expect(await counts()).toEqual({ [t.workspaceId]: 0 });
  });
});

it('the account sweep deletes them with a workspace only that person is in, and retries', async () => {
  await mirror(t, 'shop');
  const past = new Date(Date.now() - 86_400_000);
  await adminDb.accountDeletionRequest.create({
    data: { userId: t.owner.id, requestedAt: past, erasureDueAt: past },
  });
  deleteRepo.mockRejectedValueOnce(new RepoDeletionError(null, 'timeout'));

  await accountErasureSweepService.sweep();
  expect(await workspaceExists(t.workspaceId)).toBe(true);
  expect(await adminDb.githubRepo.count()).toBe(1);

  await accountErasureSweepService.sweep();
  expect(deleted()).toEqual(['shop', 'shop']);
  expect(await workspaceExists(t.workspaceId)).toBe(false);
});
