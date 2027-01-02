// MOTIR-13099 · MOTIR-13425 — changing a build-directly project into a regular one,
// against real Postgres: who may do it, what a repeated or concurrent ask answers, that
// nothing but the project's kind moves, and what the kind-scoped readers say after it.
//
// Stubbed: the session and the cookie-backed workspace context, which only a request has.
// The app role is the real one, so a foreign project is hidden by its row policy.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const signedIn = vi.hoisted(() => ({
  current: null as { userId: string; workspaceId: string } | null,
}));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () => (signedIn.current ? { user: { id: signedIn.current.userId } } : null),
}));
vi.mock('@/lib/workspaces', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspaces')>()),
  getWorkspaceContext: async () => signedIn.current,
}));

import { convertProjectToRegularAction } from '@/app/(authed)/_project-actions';
import { resolveSettingsRefusal, settingsEntryKeys } from '@/app/(authed)/settings/project/_guard';
import { db } from '@/lib/db';
import { NotProjectAdminError, ProjectNotFoundError } from '@/lib/projects/errors';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { PROJECT_NAV_ACCESS, canOfferNavDestination } from '@/lib/settings/projectNavAccess';
import { PROJECT_SETTINGS_NAV, visibleSettingsNav } from '@/lib/settings/projectSettingsNav';
import { NotAMemberError } from '@/lib/workspaces/errors';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import { addToProjectAs } from '../helpers/workspaceRoleFixtures';
import {
  seedBuildProject,
  writeLaunch,
  type BuildOwner,
} from '../buildDirectly/buildProgressFixtures';

let regular: Awaited<ReturnType<typeof makeWorkItemFixture>>;
let app: BuildOwner;
let admin: { userId: string; workspaceId: string };

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  vi.restoreAllMocks();
  regular = await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' });
  app = await seedBuildProject(regular, 'BLD');
  admin = await joinAs('admin');
  signedIn.current = admin;
});
afterAll(async () => {
  await truncateJobRuns();
  await db.$disconnect();
  await adminDb.$disconnect();
});

const person = (name: string) =>
  usersService.createUser({ email: `${name}@example.com`, password: 'hunter2hunter2', name });

/** A new person added to the workspace and the build-directly project, on `role`. */
async function joinAs(role: 'admin' | 'viewer') {
  const user = await person(role);
  const { workspaceId } = app;
  await workspacesService.addMember({ userId: user.id, workspaceId });
  await addToProjectAs({
    key: 'BLD',
    actorUserId: app.ownerId,
    ctx: app.ctx,
    targetUserId: user.id,
    role,
  });
  return { userId: user.id, workspaceId };
}

const convert = (projectId = app.projectId) => convertProjectToRegularAction(projectId);
const storedKind = async (id = app.projectId) =>
  (await adminDb.project.findUniqueOrThrow({ where: { id }, select: { kind: true } })).kind;

describe('who may convert', () => {
  it('a project administrator converts it, and the stored row is regular', async () => {
    expect(await convert()).toEqual({ status: 'converted' });
    expect(await storedKind()).toBe('regular');
  });

  it('a member who can browse but not administer is refused', async () => {
    signedIn.current = await joinAs('viewer');
    await expect(convert()).rejects.toBeInstanceOf(NotProjectAdminError);
    expect(await storedKind()).toBe('build_directly');
  });

  it('a signed-in person outside the workspace is refused at the membership check', async () => {
    const stranger = await person('stranger');
    signedIn.current = { userId: stranger.id, workspaceId: app.workspaceId };
    await expect(convert()).rejects.toBeInstanceOf(NotAMemberError);
    expect(await storedKind()).toBe('build_directly');
  });

  it('a project that is gone by the time its row is locked is told it does not exist', async () => {
    const lockById = projectRepository.lockById.bind(projectRepository);
    vi.spyOn(projectRepository, 'lockById').mockImplementationOnce(async (id, tx) => {
      vi.spyOn(projectRepository, 'findById').mockResolvedValueOnce(null);
      return lockById(id, tx);
    });
    await expect(convert()).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(await storedKind()).toBe('build_directly');
  });

  it('a workspace member who cannot browse the project is told it does not exist', async () => {
    await adminDb.project.update({
      where: { id: app.projectId },
      data: { accessMode: 'members' },
    });
    const outsider = await person('outsider');
    await workspacesService.addMember({ userId: outsider.id, workspaceId: app.workspaceId });
    signedIn.current = { userId: outsider.id, workspaceId: app.workspaceId };
    await expect(convert()).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(await storedKind()).toBe('build_directly');
  });

  it('a member of another workspace cannot reach it, and neither can an unknown id', async () => {
    const other = await makeWorkItemFixture({ name: 'Other', identifier: 'OTH' });
    signedIn.current = { userId: other.ownerId, workspaceId: other.workspaceId };
    await expect(convert()).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(convert('no-such-project')).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(await storedKind()).toBe('build_directly');
  });

  it('nobody signed in, or with no workspace, reaches the write', async () => {
    signedIn.current = null;
    await expect(convert()).rejects.toThrow('UNAUTHENTICATED');
    expect(await storedKind()).toBe('build_directly');
  });

  it('the Project type room’s write key separates the administrator from the viewer', async () => {
    const viewer = await joinAs('viewer');
    const { view, write } = settingsEntryKeys('project-type');
    const [adminHolds, viewerHolds] = await Promise.all(
      [admin, viewer].map((who) => projectAccessService.getPermissions(app.projectId, who)),
    );
    expect([adminHolds!.has(view), adminHolds!.has(write)]).toEqual([true, true]);
    expect([viewerHolds!.has(view), viewerHolds!.has(write)]).toEqual([true, false]);
  });
});

describe('asking more than once', () => {
  it('a second call answers already-regular and writes nothing', async () => {
    await convert();
    const after = await adminDb.project.findUniqueOrThrow({ where: { id: app.projectId } });
    const write = vi.spyOn(projectRepository, 'updateKind');
    expect(await convert()).toEqual({ status: 'already_regular' });
    expect(write).not.toHaveBeenCalled();
    expect(await adminDb.project.findUniqueOrThrow({ where: { id: app.projectId } })).toEqual(
      after,
    );
  });

  it('two at once are one conversion and one already-regular answer', async () => {
    // Hold the first writer inside its transaction until the second is waiting on the row,
    // so the pair really overlaps instead of happening to run one after the other.
    const updateKind = projectRepository.updateKind;
    const spy = vi.spyOn(projectRepository, 'updateKind').mockImplementation(async (...args) => {
      await vi.waitFor(async () => expect(await waitingOnALock()).toBeGreaterThan(0), {
        timeout: 4000,
        interval: 20,
      });
      return updateKind(...args);
    });
    const answers = await Promise.all([convert(), convert()]);
    expect(answers.map((a) => a.status).sort()).toEqual(['already_regular', 'converted']);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await storedKind()).toBe('regular');
  });

  it('a retry whose first answer was lost is already-regular, not a failure', async () => {
    await projectsService.convertProjectToRegularProject({
      projectId: app.projectId,
      workspaceId: app.workspaceId,
      actorUserId: app.ownerId,
    });
    expect(await convert()).toEqual({ status: 'already_regular' });
    expect(await storedKind()).toBe('regular');
  });

  it('a write that fails leaves the project as it was, and the next try converts it', async () => {
    const updateKind = projectRepository.updateKind;
    vi.spyOn(projectRepository, 'updateKind').mockImplementationOnce(async (...args) => {
      await updateKind(...args);
      throw new Error('the connection dropped');
    });
    await expect(convert()).rejects.toThrow('the connection dropped');
    expect(await storedKind()).toBe('build_directly');
    expect(await convert()).toEqual({ status: 'converted' });
  });

  it('a project that is already regular stays regular', async () => {
    const before = await adminDb.project.findUniqueOrThrow({ where: { id: regular.projectId } });
    signedIn.current = { userId: regular.ownerId, workspaceId: regular.workspaceId };
    expect(await convert(regular.projectId)).toEqual({ status: 'already_regular' });
    expect(await adminDb.project.findUniqueOrThrow({ where: { id: regular.projectId } })).toEqual(
      before,
    );
  });
});

describe('only the kind changes', () => {
  it('every other row the project owns is identical, and nothing is planned or enqueued', async () => {
    const repositoryId = await seedOnlineApp();
    const before = await everythingAround();
    expect(before.repositories.map((r) => r.id)).toEqual([repositoryId]);
    expect(before.mirrors).toHaveLength(1);
    expect(before.applications).toHaveLength(1);
    expect(before.builds).toHaveLength(1);
    expect(before.builds[0]!.expiresAt).toBeInstanceOf(Date);

    expect(await convert()).toEqual({ status: 'converted' });

    const after = await everythingAround();
    const { kind, updatedAt, ...rest } = after.project;
    const { kind: kindBefore, updatedAt: updatedBefore, ...restBefore } = before.project;
    expect([kindBefore, kind]).toEqual(['build_directly', 'regular']);
    expect(updatedAt.getTime()).toBeGreaterThanOrEqual(updatedBefore.getTime());
    expect(rest).toEqual(restBefore);
    expect({ ...after, project: null }).toEqual({ ...before, project: null });
  });
});

describe('the surfaces after it', () => {
  it('the settings rail, the navigation and the guard go from build-directly to regular', async () => {
    const before = await surfaces();
    // MOTIR-13453 — the app's own surface is the second build-directly room.
    expect(before.settings).toEqual(['project-type', 'app']);
    expect(before.room).toBeNull();
    expect(before.details).toEqual({ outcome: 'not_found' });
    expect(before.nav).toEqual(BUILD_DESTINATIONS);

    await convert();

    const after = await surfaces();
    expect(after.settings).not.toContain('project-type');
    for (const id of ['details', 'workflow', 'automation']) expect(after.settings).toContain(id);
    expect(after.room).toEqual({ outcome: 'not_found' });
    expect(after.details).toBeNull();
    expect(after.nav).toEqual(REGULAR_DESTINATIONS);
  });
});

const BUILD_DESTINATIONS = PROJECT_NAV_ACCESS.filter((e) =>
  e.projectKinds?.includes('build_directly'),
).map((e) => e.href);
/** A converted project is Developing, so a live project's pages are not among them. */
const REGULAR_DESTINATIONS = PROJECT_NAV_ACCESS.filter(
  (e) => !e.projectKinds && !e.liveProjectsOnly,
).map((e) => e.href);

/** What the shell offers the administrator, read from the stored project. */
async function surfaces() {
  const held = await projectAccessService.getPermissions(app.projectId, admin);
  const kind = await storedKind();
  return {
    settings: visibleSettingsNav(held, PROJECT_SETTINGS_NAV, {
      publicProjectsAvailable: true,
      hostedRunsAvailable: true,
      projectKind: kind,
    }).map((e) => e.id),
    room: resolveSettingsRefusal('project-type', held, kind),
    details: resolveSettingsRefusal('details', held, kind),
    nav: PROJECT_NAV_ACCESS.filter((e) => canOfferNavDestination(e.href, held, kind)).map(
      (e) => e.href,
    ),
  };
}

/** Sessions of this database waiting on another transaction's lock. */
async function waitingOnALock(): Promise<number> {
  return adminDb.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'
  `.then((rows) => rows[0]!.n);
}

/** A launched app that is online and due to expire, with its repository's mirror. */
async function seedOnlineApp(): Promise<string> {
  await adminDb.publicAddress.create({
    data: {
      workspaceId: app.workspaceId,
      hostname: 'acme.motir.site',
      kind: 'workspace_subdomain',
      status: 'active',
    },
  });
  const { buildId, repositoryId } = await writeLaunch(app);
  await adminDb.buildRecord.update({
    where: { id: buildId },
    data: { expiresAt: new Date('2027-01-20T00:00:00Z') },
  });
  const { organizationId } = await adminDb.workspace.findUniqueOrThrow({
    where: { id: app.workspaceId },
  });
  const installation = await adminDb.githubInstallation.create({
    data: {
      organizationId,
      workspaceId: app.workspaceId,
      installationId: '9913099',
      accountLogin: 'motir-projects',
      accountType: 'Organization',
    },
  });
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: installation.id,
      workspaceId: app.workspaceId,
      organizationId,
      repoId: '913099',
      owner: 'motir-projects',
      name: 'weekend-app',
      defaultBranch: 'main',
    },
  });
  await adminDb.projectRepo.update({
    where: { id: repositoryId },
    data: {
      seedSource: 'initialised',
      state: 'created',
      hostingTarget: 'fly',
      githubRepoId: mirror.id,
    },
  });
  await hostedApplicationService.ensureApplication(repositoryId);
  return repositoryId;
}

/** Every row the conversion could reach, whole, and a count of what it must not create. */
async function everythingAround() {
  const { projectId, workspaceId } = app;
  const byId = { orderBy: { id: 'asc' as const } };
  const project = await adminDb.project.findUniqueOrThrow({ where: { id: projectId } });
  return {
    project,
    members: await adminDb.projectMembership.findMany({ where: { projectId }, ...byId }),
    seats: await adminDb.workspaceMembership.findMany({
      where: { workspaceId },
      orderBy: { userId: 'asc' },
    }),
    repositories: await adminDb.projectRepo.findMany({ where: { projectId }, ...byId }),
    mirrors: await adminDb.githubRepo.findMany({ where: { workspaceId }, ...byId }),
    applications: await adminDb.hostedApplication.findMany({ where: { projectId }, ...byId }),
    builds: await adminDb.buildRecord.findMany({ where: { projectId }, ...byId }),
    created: {
      plans: await adminDb.plan.count(),
      workItems: await adminDb.workItem.count(),
      jobEvents: await adminDb.jobEvent.count(),
      jobs: await adminDb.jobQueueRun.count(),
      generationJobs: await adminDb.generationJob.count(),
    },
  };
}
