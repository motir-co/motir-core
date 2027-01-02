import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { toProjectDTO } from '@/lib/mappers/projectMappers';
import { hasMotirRepository } from '@/lib/environmentConfig/motirRepositories';
import { SEED_SOURCE_ORGANIZATION } from '@/lib/projectRepos/vocabulary';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { BUILTIN_ROLE_PERMISSIONS } from '@/lib/permissions/builtinRoles';
import { PROJECT_NAV_ACCESS, canOfferNavDestination } from '@/lib/settings/projectNavAccess';
import {
  PROJECT_SETTINGS_NAV,
  hasVisibleSettingsArea,
  toSettingsNavPermissions,
  visibleSettingsNav,
  type SettingsNavEntry,
} from '@/lib/settings/projectSettingsNav';
import { resolveSettingsRefusal } from '@/app/(authed)/settings/project/_guard';
import type { ProjectKind } from '@/lib/dto/projects';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// Story MOTIR-13098 · MOTIR-13172 — the project-kind gate over the REAL datastore
// and the REAL registries. The unit suites mock one seam each; this one holds the
// writer (create path → stored row → DTO → `getActiveProject`) and the four
// consumers (settings filter, Settings-door predicate, navigation gate,
// destination guard) to ONE answer per kind. It adds no production code.

const { workspaceContext } = vi.hoisted(() => ({
  workspaceContext: { current: null as { userId: string; workspaceId: string } | null },
}));
vi.mock('@/lib/workspaces', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspaces')>()),
  getWorkspaceContext: async () => workspaceContext.current,
}));

import { getActiveProject } from '@/lib/projects';

const ADMIN = toSettingsNavPermissions([...BUILTIN_ROLE_PERMISSIONS.admin]);
const BUILD = { publicProjectsAvailable: true, hostedRunsAvailable: true };
const KINDS: ProjectKind[] = ['regular', 'build_directly'];

beforeEach(async () => {
  await truncateAuthTables();
  workspaceContext.current = null;
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function setup() {
  const owner = await usersService.createUser({
    email: 'owner@example.com',
    password: 'hunter2hunter2',
    name: 'Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Acme',
    ownerUserId: owner.id,
  });
  const ctx = { userId: owner.id, workspaceId: workspace.id };
  workspaceContext.current = ctx;
  return { owner, workspace, ctx };
}

async function makeProject(
  fx: Awaited<ReturnType<typeof setup>>,
  name: string,
  kind?: ProjectKind,
) {
  const project = await projectsService.createProject({
    actorUserId: fx.owner.id,
    workspaceId: fx.workspace.id,
    name,
    ...(kind ? { kind } : {}),
  });
  await projectsService.setActiveProject({
    userId: fx.owner.id,
    workspaceId: fx.workspace.id,
    projectId: project.id,
  });
  return project;
}

/** Everything the shell derives from one project, fed into the shared filters. */
async function surfaceOf(fx: Awaited<ReturnType<typeof setup>>) {
  const active = (await getActiveProject())!;
  const kind = active.project.kind;
  const rows = await projectRepoSetService.listByProject(active.projectId, fx.ctx);
  const availability = {
    ...BUILD,
    motirRepositoriesPresent: hasMotirRepository(rows),
    projectKind: kind,
  };
  const settings = visibleSettingsNav(ADMIN, PROJECT_SETTINGS_NAV, availability).map((e) => e.id);
  return {
    kind,
    settings,
    door: hasVisibleSettingsArea(ADMIN, availability),
    nav: PROJECT_NAV_ACCESS.map((e) => [e.href, canOfferNavDestination(e.href, ADMIN, kind)]),
    guard: PROJECT_SETTINGS_NAV.map((e) => [e.id, resolveSettingsRefusal(e.id, ADMIN, kind)]),
  };
}

describe('the kind travels from the create path to the shell', () => {
  it('a project made with no kind, and one left to the column default, read regular everywhere', async () => {
    const fx = await setup();
    const made = await makeProject(fx, 'Plain');
    expect(made.kind).toBe('regular');
    const stored = await adminDb.project.findUniqueOrThrow({ where: { id: made.id } });
    expect(stored.kind).toBe('regular');
    expect(toProjectDTO(stored).kind).toBe('regular');
    expect((await getActiveProject())!.project.kind).toBe('regular');

    // A row inserted leaving the column to its default (the fixture writes no kind).
    const bare = await makeWorkItemFixture();
    const row = await adminDb.project.findUniqueOrThrow({ where: { id: bare.projectId } });
    expect(row.kind).toBe('regular');
    expect(toProjectDTO(row).kind).toBe('regular');
  });

  it('a build-directly project reads build_directly on the row, the DTO and getActiveProject', async () => {
    const fx = await setup();
    const made = await makeProject(fx, 'Direct', 'build_directly');
    expect(made.kind).toBe('build_directly');
    const stored = await adminDb.project.findUniqueOrThrow({ where: { id: made.id } });
    expect(stored.kind).toBe('build_directly');
    expect(toProjectDTO(stored).kind).toBe('build_directly');
    expect((await getActiveProject())!.project.kind).toBe('build_directly');
  });

  it('the kind comes from the project row — adding a Motir-hosted repository changes nothing', async () => {
    const fx = await setup();
    const made = await makeProject(fx, 'Direct', 'build_directly');
    const before = (await getActiveProject())!.project.kind;
    await projectRepoSetService.addRow(made.id, { role: 'web', name: 'direct-app' }, fx.ctx);
    const after = (await getActiveProject())!.project.kind;
    expect([before, after]).toEqual(['build_directly', 'build_directly']);
  });
});

/** The rooms a build-directly project is offered, in rail order (MOTIR-13168 · MOTIR-13453). */
const BUILD_DIRECTLY_ROOMS = ['project-type', 'app'];

describe('one answer per kind across the four consumers', () => {
  it('a build-directly project: Project type and App only, door open, guard open for them and not-found elsewhere', async () => {
    const fx = await setup();
    await makeProject(fx, 'Direct', 'build_directly');
    const s = await surfaceOf(fx);
    // MOTIR-13453 — the app's own surface joins Project type: the two rooms a
    // build-directly project is offered.
    expect(s.settings).toEqual(BUILD_DIRECTLY_ROOMS);
    expect(s.door).toBe(true);
    for (const [id, decision] of s.guard) {
      expect(decision, String(id)).toEqual(
        BUILD_DIRECTLY_ROOMS.includes(String(id)) ? null : { outcome: 'not_found' },
      );
    }
  });

  it('a regular project: the shipped rail, no Project type, and the guard refuses its address', async () => {
    const fx = await setup();
    await makeProject(fx, 'Plain');
    const s = await surfaceOf(fx);
    expect(s.settings).toEqual(
      visibleSettingsNav(ADMIN, PROJECT_SETTINGS_NAV, { ...BUILD, projectKind: 'regular' }).map(
        (e) => e.id,
      ),
    );
    expect(s.settings).not.toContain('project-type');
    expect(resolveSettingsRefusal('project-type', ADMIN, 'regular')).toEqual({
      outcome: 'not_found',
    });
  });

  it('a regular project is unchanged by the kind axis: kind supplied or absent', async () => {
    const withKind = visibleSettingsNav(ADMIN, PROJECT_SETTINGS_NAV, {
      ...BUILD,
      projectKind: 'regular',
    });
    const without = visibleSettingsNav(ADMIN, PROJECT_SETTINGS_NAV, BUILD);
    expect(withKind).toEqual(without);
    for (const entry of PROJECT_NAV_ACCESS) {
      expect(canOfferNavDestination(entry.href, ADMIN, 'regular')).toBe(
        canOfferNavDestination(entry.href, ADMIN),
      );
    }
  });

  it('an entry declaring no kind scope is offered in a regular project only (closed by default)', () => {
    const fixture: SettingsNavEntry = {
      ...PROJECT_SETTINGS_NAV.find((e) => e.id === 'details')!,
      id: 'details',
    };
    expect(fixture.projectKinds).toBeUndefined();
    const offered = (projectKind: ProjectKind) =>
      visibleSettingsNav(ADMIN, [fixture], { ...BUILD, projectKind }).length;
    expect([offered('regular'), offered('build_directly')]).toEqual([1, 0]);
  });

  it('the navigation map offers the App destination alone to build-directly, never the fifteen others', () => {
    const scoped = (kind: ProjectKind) =>
      PROJECT_NAV_ACCESS.filter((e) => canOfferNavDestination(e.href, ADMIN, kind)).map(
        (e) => e.href,
      );
    const build = scoped('build_directly');
    expect(build).toEqual(
      PROJECT_NAV_ACCESS.filter((e) => e.projectKinds?.includes('build_directly')).map(
        (e) => e.href,
      ),
    );
    expect(build.length).toBeGreaterThan(0);
    const regular = scoped('regular');
    for (const href of build) expect(regular).not.toContain(href);
    for (const href of regular) expect(build).not.toContain(href);
    // No phase is named, so the map answers as it does for a Developing project.
    expect(regular).toEqual(
      PROJECT_NAV_ACCESS.filter((e) => !e.projectKinds && !e.liveProjectsOnly).map((e) => e.href),
    );
  });

  it('a room opened by address in a project of the other kind is refused as not-found', () => {
    expect(resolveSettingsRefusal('details', ADMIN, 'build_directly')).toEqual({
      outcome: 'not_found',
    });
    expect(resolveSettingsRefusal('project-type', ADMIN, 'regular')).toEqual({
      outcome: 'not_found',
    });
    expect(resolveSettingsRefusal('project-type', ADMIN, 'build_directly')).toBeNull();
    expect(resolveSettingsRefusal('details', ADMIN, 'regular')).toBeNull();
  });
});

describe('a build-directly project answers identically with and without its repository row', () => {
  it('the filtered rail, the door, every nav answer and every guard decision match', async () => {
    const fx = await setup();
    const empty = await makeProject(fx, 'Empty', 'build_directly');
    const withoutRepo = await surfaceOf(fx);

    const hosted = await makeProject(fx, 'Hosted', 'build_directly');
    await projectRepoSetService.addRow(hosted.id, { role: 'web', name: 'hosted-app' }, fx.ctx);
    const withRepo = await surfaceOf(fx);

    expect(empty.id).not.toBe(hosted.id);
    expect(withRepo).toEqual(withoutRepo);
    // Neither state offers a Code destination or a repository room.
    expect(withRepo.nav.filter(([, offered]) => offered).map(([href]) => href)).not.toContain(
      '/code',
    );
    expect(withRepo.settings).not.toContain('repositories');
  });

  it('an organisation-seeded repository changes nothing either', async () => {
    const fx = await setup();
    const project = await makeProject(fx, 'Customer', 'build_directly');
    const row = await projectRepoSetService.addRow(
      project.id,
      { role: 'api', name: 'their-api' },
      fx.ctx,
    );
    await adminDb.projectRepo.update({
      where: { id: row.id },
      data: { seedSource: SEED_SOURCE_ORGANIZATION },
    });
    expect((await surfaceOf(fx)).settings).toEqual(BUILD_DIRECTLY_ROOMS);
  });
});

describe('both kinds are stored and listed', () => {
  it.each(KINDS)('createProject stores %s', async (kind) => {
    const fx = await setup();
    const made = await makeProject(fx, `P-${kind}`, kind);
    const stored = await adminDb.project.findUniqueOrThrow({ where: { id: made.id } });
    expect(stored.kind).toBe(kind);
  });
});
