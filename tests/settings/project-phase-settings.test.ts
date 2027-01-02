import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { projectsService } from '@/lib/services/projectsService';
import { projectMembersService } from '@/lib/services/projectMembersService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import {
  decideProjectPhaseChange,
  projectPhaseService as service,
} from '@/lib/services/projectPhaseService';
import { projectRepository } from '@/lib/repositories/projectRepository';
import * as releasePresence from '@/lib/releases/releasePresence';
import {
  NotProjectAdminError,
  ProjectNotFoundError,
  ProjectPhaseLockedError,
} from '@/lib/projects/errors';
import { PROJECT_PHASE_VALUES, type ProjectDTO, type ProjectPhase } from '@/lib/dto/projects';
import type { ProjectContext } from '@/lib/projects';
import type { WorkspaceContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { addToProjectAs } from '../helpers/workspaceRoleFixtures';

// Subtask MOTIR-13808 — the project's phase over the REAL stack: the READ takes
// `project:browse`, the WRITE takes `project:administer`, and one change is refused:
// a live project with a release going back to developing.
//
// `getSession` + `getActiveProject` are the only mocks (the no-cookie test env).

const sessionUser = { id: '', email: '', name: 'Actor' };
let activeCtx: ProjectContext | null = null;

vi.mock('@/lib/auth', () => ({
  getSession: vi.fn(async () => (sessionUser.id ? { user: sessionUser } : null)),
}));
vi.mock('@/lib/projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/projects')>()),
  getActiveProject: vi.fn(async () => activeCtx),
}));

const { setProjectPhaseAction } = await import('@/app/(authed)/settings/project/actions');

const PASSWORD = 'project-phase-settings-pass-123';

beforeEach(async () => {
  await truncateAuthTables();
});

afterEach(() => {
  activeCtx = null;
  sessionUser.id = '';
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

interface Seeded {
  project: ProjectDTO;
  key: string;
  admin: WorkspaceContext;
  member: WorkspaceContext;
  /** A workspace member with no role on a members-only project: cannot browse it. */
  outsider: WorkspaceContext;
}

async function seed(slug: string): Promise<Seeded> {
  const user = (name: string) =>
    usersService.createUser({ email: `${name}-${slug}@ex.com`, password: PASSWORD, name });
  const owner = await user('owner');
  const { workspace } = await workspacesService.createWorkspace({
    name: `WS ${slug}`,
    ownerUserId: owner.id,
  });
  const project = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    name: `Project ${slug}`,
  });
  const ownerCtx = { userId: owner.id, workspaceId: workspace.id };
  await projectMembersService.setAccessMode({
    key: project.identifier,
    actorUserId: owner.id,
    ctx: ownerCtx,
    mode: 'members',
  });

  async function actor(role: 'admin' | 'member' | null): Promise<WorkspaceContext> {
    const u = await user(role ?? 'outsider');
    await workspacesService.addMember({ userId: u.id, workspaceId: workspace.id });
    if (role) {
      await addToProjectAs({
        key: project.identifier,
        actorUserId: owner.id,
        ctx: ownerCtx,
        targetUserId: u.id,
        role,
      });
    }
    return { userId: u.id, workspaceId: workspace.id };
  }

  return {
    project,
    key: project.identifier,
    admin: await actor('admin'),
    member: await actor('member'),
    outsider: await actor(null),
  };
}

const row = (s: Seeded) => adminDb.project.findUniqueOrThrow({ where: { id: s.project.id } });
const stored = async (s: Seeded) => (await row(s)).phase;
const store = (s: Seeded, phase: ProjectPhase) =>
  adminDb.project.update({ where: { id: s.project.id }, data: { phase } });
const addRelease = (s: Seeded) =>
  adminDb.release.create({
    data: {
      workspaceId: s.admin.workspaceId,
      projectId: s.project.id,
      version: '1.0',
      releaseDate: new Date('2027-03-01T00:00:00.000Z'),
    },
  });

const rejection = (run: Promise<unknown>) =>
  run.then(
    () => {
      throw new Error('expected a refusal');
    },
    (err: unknown) => err as Error,
  );

describe('decideProjectPhaseChange', () => {
  const allowed = { allowed: true };
  const refused = { allowed: false, reason: 'PROJECT_HAS_RELEASE' };

  it.each([
    ['developing', 'developing', false, allowed],
    ['developing', 'developing', true, allowed],
    ['developing', 'live', false, allowed],
    ['developing', 'live', true, allowed],
    ['live', 'live', false, allowed],
    ['live', 'live', true, allowed],
    ['live', 'developing', false, allowed],
    ['live', 'developing', true, refused],
  ] as const)('%s → %s with a release: %s', (current, next, hasRelease, answer) => {
    expect(decideProjectPhaseChange(current, next, hasRelease)).toEqual(answer);
  });
});

describe('getProjectPhase', () => {
  it('reads developing until somebody sets it, then the stored value', async () => {
    const s = await seed('read');
    expect(await service.getProjectPhase({ key: s.key, ctx: s.admin })).toBe('developing');
    await store(s, 'live');
    expect(await service.getProjectPhase({ key: s.key.toLowerCase(), ctx: s.admin })).toBe('live');
  });

  it('answers a member who may browse but not administer', async () => {
    const s = await seed('member-read');
    await store(s, 'live');
    expect(await service.getProjectPhase({ key: s.key, ctx: s.member })).toBe('live');
  });

  it('refuses a non-browser exactly as it refuses a missing project', async () => {
    const s = await seed('outsider-read');
    const hidden = await rejection(service.getProjectPhase({ key: s.key, ctx: s.outsider }));
    const missing = await rejection(service.getProjectPhase({ key: 'NOPE', ctx: s.outsider }));
    expect(hidden).toBeInstanceOf(ProjectNotFoundError);
    expect(missing).toBeInstanceOf(ProjectNotFoundError);
    expect(hidden.message.replace(s.key, 'NOPE')).toBe(missing.message);
    expect(hidden.message).not.toContain(s.project.id);
  });

  it('refuses a key of another workspace as missing', async () => {
    const s = await seed('ws-a');
    const other = await seed('ws-b');
    await expect(service.getProjectPhase({ key: 'NOPE', ctx: other.admin })).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(
      service.getProjectPhase({
        key: s.key,
        ctx: { userId: other.admin.userId, workspaceId: s.admin.workspaceId },
      }),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  it('refuses as missing when the row is gone by the time it is read', async () => {
    const s = await seed('vanished');
    vi.spyOn(projectRepository, 'findPhase').mockResolvedValueOnce(null);
    await expect(service.getProjectPhase({ key: s.key, ctx: s.admin })).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
  });

  it('lets an unexpected failure of the gate through unchanged', async () => {
    const s = await seed('gate-failure');
    const { projectAccessService } = await import('@/lib/services/projectAccessService');
    const failure = new Error('database went away');
    vi.spyOn(projectAccessService, 'assertPermission').mockRejectedValueOnce(failure);
    await expect(service.getProjectPhase({ key: s.key, ctx: s.admin })).rejects.toBe(failure);
  });
});

describe('setProjectPhase', () => {
  it('an administrator moves the project to live, and the read follows', async () => {
    const s = await seed('set-live');
    const answered = await service.setProjectPhase({ key: s.key, ctx: s.admin, phase: 'live' });
    expect(answered).toBe('live');
    expect(await service.getProjectPhase({ key: s.key, ctx: s.member })).toBe('live');
  });

  it('writing the value already held leaves the row unchanged, even with a release', async () => {
    const s = await seed('noop');
    await store(s, 'live');
    await addRelease(s);
    const before = await row(s);
    const write = vi.spyOn(projectRepository, 'updatePhase');
    expect(await service.setProjectPhase({ key: s.key, ctx: s.admin, phase: 'live' })).toBe('live');
    expect(write).not.toHaveBeenCalled();
    expect(await row(s)).toEqual(before);
  });

  it('a member is refused as not an admin, and nothing is stored', async () => {
    const s = await seed('member-write');
    await expect(
      service.setProjectPhase({ key: s.key, ctx: s.member, phase: 'live' }),
    ).rejects.toBeInstanceOf(NotProjectAdminError);
    expect(await stored(s)).toBe('developing');
  });

  it('a non-browser is refused as not found, without the internal id, and nothing is stored', async () => {
    const s = await seed('outsider-write');
    const err = await rejection(
      service.setProjectPhase({ key: s.key, ctx: s.outsider, phase: 'live' }),
    );
    expect(err).toBeInstanceOf(ProjectNotFoundError);
    expect(err.message).not.toContain(s.project.id);
    expect(await stored(s)).toBe('developing');
  });

  it('refuses a live project with a release going back to developing, and keeps it live', async () => {
    const s = await seed('locked');
    await store(s, 'live');
    await addRelease(s);
    const err = await rejection(
      service.setProjectPhase({ key: s.key, ctx: s.admin, phase: 'developing' }),
    );
    expect(err).toBeInstanceOf(ProjectPhaseLockedError);
    expect(err).toMatchObject({ code: 'PROJECT_PHASE_LOCKED', projectId: s.project.id });
    expect(await stored(s)).toBe('live');
  });

  it('stores the same change for a project with no release', async () => {
    const s = await seed('unlocked');
    await store(s, 'live');
    const answered = await service.setProjectPhase({
      key: s.key,
      ctx: s.admin,
      phase: 'developing',
    });
    expect(answered).toBe('developing');
    expect(await stored(s)).toBe('developing');
  });

  it('asks the release question about this project in its workspace, once', async () => {
    const s = await seed('asked');
    const question = vi.spyOn(releasePresence, 'projectHasRelease');
    await service.setProjectPhase({ key: s.key, ctx: s.admin, phase: 'live' });
    expect(question.mock.calls.map(([id, workspaceId]) => [id, workspaceId])).toEqual([
      [s.project.id, s.admin.workspaceId],
    ]);
  });

  it('two writes at once leave one whole phase, and each answers the value it asked for', async () => {
    const s = await seed('race');
    for (let round = 0; round < 5; round += 1) {
      const answers = await Promise.all(
        PROJECT_PHASE_VALUES.map((phase) =>
          service.setProjectPhase({ key: s.key, ctx: s.admin, phase }),
        ),
      );
      expect(answers).toEqual([...PROJECT_PHASE_VALUES]);
      expect(PROJECT_PHASE_VALUES).toContain(await stored(s));
    }
  });
});

describe('setProjectPhaseAction', () => {
  function actAs(s: Seeded, ctx: WorkspaceContext, project: ProjectDTO = s.project) {
    sessionUser.id = ctx.userId;
    activeCtx = { ...ctx, projectId: project.id, project };
  }

  it('answers the stored phase', async () => {
    const s = await seed('act-ok');
    actAs(s, s.admin);
    expect(await setProjectPhaseAction('live')).toEqual({ ok: true, phase: 'live' });
    expect(await stored(s)).toBe('live');
  });

  it('maps the refused revert to PHASE_LOCKED', async () => {
    const s = await seed('act-locked');
    await store(s, 'live');
    actAs(s, s.admin);
    vi.spyOn(service, 'setProjectPhase').mockRejectedValueOnce(
      new ProjectPhaseLockedError(s.project.id),
    );
    expect(await setProjectPhaseAction('developing')).toEqual({ ok: false, code: 'PHASE_LOCKED' });
  });

  it('maps a member to NOT_ADMIN', async () => {
    const s = await seed('act-member');
    actAs(s, s.member);
    expect(await setProjectPhaseAction('live')).toEqual({ ok: false, code: 'NOT_ADMIN' });
    expect(await stored(s)).toBe('developing');
  });

  it('refuses a value outside the two phases before any service call', async () => {
    const s = await seed('act-invalid');
    actAs(s, s.admin);
    const call = vi.spyOn(service, 'setProjectPhase');
    expect(await setProjectPhaseAction('retired' as ProjectPhase)).toEqual({
      ok: false,
      code: 'INVALID_PHASE',
    });
    expect(call).not.toHaveBeenCalled();
    expect(await stored(s)).toBe('developing');
  });

  it('maps an unresolvable project to UNKNOWN', async () => {
    const s = await seed('act-unknown');
    actAs(s, s.admin, { ...s.project, identifier: 'NOPE' });
    expect(await setProjectPhaseAction('live')).toEqual({ ok: false, code: 'UNKNOWN' });
  });

  it('lets an unexpected failure through', async () => {
    const s = await seed('act-throw');
    actAs(s, s.admin);
    vi.spyOn(service, 'setProjectPhase').mockRejectedValueOnce(new Error('boom'));
    await expect(setProjectPhaseAction('live')).rejects.toThrow('boom');
  });
});
