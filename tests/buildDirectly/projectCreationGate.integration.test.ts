// MOTIR-13491 — only a workspace manager creates a project, on every path that can make one,
// over real Postgres. A refusal comes from the permission and leaves nothing behind. The
// session and Next's request calls are the only stubs, and any network call fails the test,
// the gateway's key mint included.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', async (original) => (await import('./requestScope')).authModule(original));
vi.mock('next/headers', async () => (await import('./requestScope')).headersModule());
vi.mock('next/navigation', async () => (await import('./requestScope')).navigationModule());
vi.mock('next-intl/server', async () => (await import('./requestScope')).intlModule());
vi.mock('next/cache', async (original) => (await import('./requestScope')).cacheModule(original));

import {
  createProjectAction,
  recordCreateProjectChoiceAction,
  startNewAiProjectAction,
} from '@/app/(authed)/_project-actions';
import { makePlanAction, tryAgainAction } from '@/app/(authed)/apps/_actions';
import BuildPathPage from '@/app/(onboarding)/onboarding/build/[choiceId]/page';
import { db } from '@/lib/db';
import { buildDirectlyLaunchService } from '@/lib/services/buildDirectlyLaunchService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectsService } from '@/lib/services/projectsService';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { createCustomRoleAs, setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';
import { seedBuildProject, writeLaunch, type BuildOwner } from './buildProgressFixtures';
import { addToOrganisation } from './directDeployFixtures';
import { NotFoundSignal, RedirectSignal, session } from './requestScope';

const IDEA = 'Track team expenses';
const DENIED = { code: 'WORKSPACE_PERMISSION_DENIED', permission: 'project:create' };

let regular: BuildOwner;
let built: BuildOwner;
let logs: ReturnType<typeof vi.spyOn>;
const network = vi.fn(async (input: unknown) => {
  throw new Error(`no network call is expected: ${String(input)}`);
});

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubGlobal('fetch', network);
  logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  regular = await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' });
  built = await seedBuildProject(regular, 'BLD');
  await writeLaunch(built, { idea: IDEA });
});
afterEach(() => {
  expect(network).not.toHaveBeenCalled();
  network.mockClear();
  session.userId = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

type BuiltIn = 'manager' | 'member' | 'viewer';
/** Someone in the workspace, signed in on the directly built app's project. */
async function signIn(role: BuiltIn, customRoleId?: string): Promise<string> {
  const { id: userId } = await createTestUser();
  const { workspaceId, projectId } = built;
  await adminDb.workspaceMembership.create({ data: { userId, workspaceId, workspaceRole: role } });
  if (customRoleId) await setWorkspaceRoleFor(userId, workspaceId, customRoleId);
  await projectsService.setActiveProject({ userId, workspaceId, projectId });
  session.userId = userId;
  return userId;
}

/** Everything a created project can leave: its rows, its repository, its job, its build. */
const left = async () => ({
  projects: await adminDb.project.count(),
  repositories: await adminDb.projectRepo.count(),
  jobs: await adminDb.generationJob.count(),
  builds: await adminDb.buildRecord.count(),
});
const create = (actorUserId: string) =>
  projectsService.createProject({ workspaceId: built.workspaceId, actorUserId, name: 'Mine' });
const pick = (userId: string) =>
  onboardingChoiceService.createChoice({
    workspaceId: built.workspaceId,
    userId,
    ideaText: IDEA,
    choice: 'build_directly',
  });
const launch = (choiceId: string, userId: string) =>
  buildDirectlyLaunchService.launchBuildDirectly({
    choiceId,
    userId,
    workspaceId: built.workspaceId,
    locale: 'en',
  });
const buildPath = (choiceId: string) => BuildPathPage({ params: Promise.resolve({ choiceId }) });

/** A path whose own answer hides the reason logs the error it caught. */
async function refusedAndLogged(outcome: Promise<unknown>) {
  expect(await outcome).toEqual({ ok: false, code: 'FAILED' });
  expect(logs.mock.calls.at(-1)?.[1]).toMatchObject(DENIED);
}

const PATHS: [string, (userId: string) => Promise<unknown>][] = [
  ['the service', (userId) => expect(create(userId)).rejects.toMatchObject(DENIED)],
  [
    'the create dialog',
    () => expect(createProjectAction({ name: 'Mine' })).rejects.toMatchObject(DENIED),
  ],
  [
    'Plan a new project with AI',
    () => expect(startNewAiProjectAction()).rejects.toMatchObject(DENIED),
  ],
  [
    'Make a plan, in the create-project question',
    () => refusedAndLogged(recordCreateProjectChoiceAction(IDEA, 'plan')),
  ],
  ['Make a plan, on the build page', () => refusedAndLogged(makePlanAction())],
  [
    'Build it directly',
    async (userId) => {
      const choice = await pick(userId);
      await expect(launch(choice.id, userId)).rejects.toMatchObject(DENIED);
      await expect(buildPath(choice.id)).rejects.toBeInstanceOf(NotFoundSignal);
      expect(await adminDb.buildRecord.count({ where: { choiceId: choice.id } })).toBe(0);
    },
  ],
  [
    'Try again, on the build page',
    async (userId) => {
      // The press only records the pick; the launch it leads to is what refuses.
      const to = await tryAgainAction().catch((signal: unknown) => signal);
      expect(to).toBeInstanceOf(RedirectSignal);
      const choiceId = (to as RedirectSignal).to.replace('/onboarding/build/', '');
      await expect(launch(choiceId, userId)).rejects.toMatchObject(DENIED);
      await expect(buildPath(choiceId)).rejects.toBeInstanceOf(NotFoundSignal);
      expect(await adminDb.buildRecord.count({ where: { choiceId } })).toBe(0);
    },
  ],
];

describe.each(PATHS)('%s', (_path, attempt) => {
  it.each(['member', 'viewer'] as const)('creates nothing for a %s', async (role) => {
    const userId = await signIn(role);
    const before = await left();
    await attempt(userId);
    expect(await left()).toEqual(before);
  });
});

describe('a custom role', () => {
  it.each([
    ['given everything a role can be given', ['project:browse', 'app:deploy', 'work_item:edit']],
    ['whose stored list holds project:create', ['project:browse', 'project:create']],
  ])('%s cannot create a project', async (_what, permissions) => {
    const role = await createCustomRoleAs({ ctx: built.ctx, name: 'Lead', permissions });
    const userId = await signIn('member', role.id);
    const before = await left();
    await expect(create(userId)).rejects.toMatchObject(DENIED);
    await expect(createProjectAction({ name: 'Mine' })).rejects.toMatchObject(DENIED);
    expect(await left()).toEqual(before);
    expect(await projectsService.canOfferCreateProject(userId, built.workspaceId)).toBe(false);
  });
});

describe('a workspace manager', () => {
  it('creates one from Make a plan and from the dialog', async () => {
    const userId = await signIn('manager');
    const { projects } = await left();
    await expect(makePlanAction()).rejects.toMatchObject({ to: '/onboarding/discovery' });
    expect(await createProjectAction({ name: 'Mine' })).toMatchObject({ name: 'Mine' });
    expect((await left()).projects).toBe(projects + 2);
    expect(await projectsService.canOfferCreateProject(userId, built.workspaceId)).toBe(true);
  });

  it.each(['owner', 'admin'] as const)(
    'is what an organisation %s counts as, with no place in the workspace',
    async (role) => {
      const userId = await addToOrganisation(built.workspaceId, role);
      expect(await create(userId)).toMatchObject({ name: 'Mine' });
      await expect(
        projectAccessService.assertCanDeployApp(built.workspaceId, {
          userId,
          workspaceId: built.workspaceId,
        }),
      ).resolves.toBeUndefined();
    },
  );
});

it('leaves the default project Motir makes by itself to a member', async () => {
  const userId = await signIn('member');
  await adminDb.workspaceMembership.updateMany({ data: { activeProjectId: null } });
  await adminDb.project.deleteMany();
  const project = await projectsService.ensureDefaultProject({
    workspaceId: built.workspaceId,
    actorUserId: userId,
  });
  expect(project).toMatchObject({ kind: 'regular' });
  expect(await adminDb.project.count()).toBe(1);
});
