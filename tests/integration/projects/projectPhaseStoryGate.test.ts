import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { PROJECT_PHASE_VALUES, type ProjectPhase } from '@/lib/dto/projects';
import { decideProjectPhaseChange, projectPhaseService } from '@/lib/services/projectPhaseService';
import { projectHasReleaseTrain } from '@/lib/releaseTrains/releaseTrainPresence';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { NotProjectAdminError, ProjectPhaseLockedError } from '@/lib/projects/errors';
import type { ProjectContext } from '@/lib/projects';
import type { WorkspaceContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

// MOTIR-13811 — the project's phase assembled, against a real Postgres: the column's
// default, the permission resolved over real membership rows, the one refused change and
// what the settings action answers.
//
// Mocked: the session and active-project seams (no cookies here) and the release-train
// seam, which DELEGATES to the shipped one unless a case says a train exists. No release
// train can exist yet, so that is the only way to reach the refusal through the action,
// and the delegation is what catches a seam that always answers yes.

let session: { user: { id: string; email: string; name: string } } | null = null;
let active: ProjectContext | null = null;

vi.mock('@/lib/auth', () => ({ getSession: vi.fn(async () => session) }));
vi.mock('@/lib/projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/projects')>()),
  getActiveProject: vi.fn(async () => active),
}));
vi.mock('@/lib/releaseTrains/releaseTrainPresence', async (importOriginal) => {
  const shipped = await importOriginal<typeof import('@/lib/releaseTrains/releaseTrainPresence')>();
  return { projectHasReleaseTrain: vi.fn(shipped.projectHasReleaseTrain) };
});

const { setProjectPhaseAction } = await import('@/app/(authed)/settings/project/actions');

beforeEach(async () => {
  await truncateAuthTables();
});

afterEach(() => {
  session = null;
  active = null;
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const storedPhase = async (id: string): Promise<ProjectPhase> =>
  (await adminDb.project.findUniqueOrThrow({ where: { id } })).phase;

const read = (fx: WorkItemFixture, ctx: WorkspaceContext = fx.ctx) =>
  projectPhaseService.getProjectPhase({ key: fx.projectIdentifier, ctx });

const write = (fx: WorkItemFixture, phase: ProjectPhase, ctx: WorkspaceContext = fx.ctx) =>
  projectPhaseService.setProjectPhase({ key: fx.projectIdentifier, ctx, phase });

/** In the workspace, not its owner: browses the project, does not administer it. */
async function plainMember(fx: WorkItemFixture): Promise<WorkspaceContext> {
  const user = await usersService.createUser({
    email: 'member@example.com',
    password: 'hunter2hunter2',
    name: 'Member',
  });
  await workspacesService.addMember({ userId: user.id, workspaceId: fx.workspaceId });
  return { userId: user.id, workspaceId: fx.workspaceId };
}

function actAs(fx: WorkItemFixture, ctx: WorkspaceContext) {
  session = { user: { id: ctx.userId, email: 'actor@example.com', name: 'Actor' } };
  active = { ...ctx, projectId: fx.projectId, project: fx.project };
}

describe('a project nobody has set a phase on is developing', () => {
  it('through the row, the project read and the phase read, when it is created', async () => {
    const fx = await makeWorkItemFixture();
    expect(await storedPhase(fx.projectId)).toBe('developing');
    expect(fx.project.phase).toBe('developing');
    expect((await projectsService.getDetails(fx.projectIdentifier, fx.ctx)).phase).toBe(
      'developing',
    );
    expect(await read(fx)).toBe('developing');
  });

  it('and when its row was inserted naming no phase at all', async () => {
    const fx = await makeWorkItemFixture();
    const id = randomUUID();
    // Raw SQL: the Prisma client could fill the default in itself, and the claim is about
    // the column's.
    await adminDb.$executeRaw`
      INSERT INTO "project" ("id", "workspaceId", "name", "slug", "identifier", "updatedAt")
      VALUES (${id}, ${fx.workspaceId}, 'Older', 'older', 'OLDR', now())`;
    expect(await storedPhase(id)).toBe('developing');
    expect(await projectPhaseService.getProjectPhase({ key: 'OLDR', ctx: fx.ctx })).toBe(
      'developing',
    );
  });
});

describe('who may change it', () => {
  it('a plain workspace member reads it, and is refused the write by the service', async () => {
    const fx = await makeWorkItemFixture();
    const member = await plainMember(fx);
    expect(await read(fx, member)).toBe('developing');
    await expect(write(fx, 'live', member)).rejects.toBeInstanceOf(NotProjectAdminError);
    expect(await storedPhase(fx.projectId)).toBe('developing');
  });

  it('and by the settings action, as not an admin rather than as a locked phase', async () => {
    const fx = await makeWorkItemFixture();
    actAs(fx, await plainMember(fx));
    expect(await setProjectPhaseAction('live')).toEqual({ ok: false, code: 'NOT_ADMIN' });
    expect(await storedPhase(fx.projectId)).toBe('developing');
  });

  it('the workspace owner sets it live and back, and a fresh read agrees each time', async () => {
    const fx = await makeWorkItemFixture();
    for (const phase of ['live', 'developing'] as const) {
      expect(await write(fx, phase)).toBe(phase);
      expect(await read(fx)).toBe(phase);
      expect(await storedPhase(fx.projectId)).toBe(phase);
    }
  });
});

describe('the one refused change', () => {
  const cells = PROJECT_PHASE_VALUES.flatMap((current) =>
    PROJECT_PHASE_VALUES.flatMap((next) =>
      [false, true].map((hasTrain) => ({ current, next, hasTrain })),
    ),
  );

  it('is live to developing with a train, and no other cell of the matrix', () => {
    expect(cells).toHaveLength(8);
    const refused = cells.filter(
      (c) => !decideProjectPhaseChange(c.current, c.next, c.hasTrain).allowed,
    );
    expect(refused).toEqual([{ current: 'live', next: 'developing', hasTrain: true }]);
    for (const c of cells) {
      expect(decideProjectPhaseChange(c.current, c.next, c.hasTrain)).toEqual(
        refused.includes(c)
          ? { allowed: false, reason: 'PROJECT_HAS_RELEASE_TRAIN' }
          : { allowed: true },
      );
    }
  });

  it('is thrown by the service when its train reader finds one, and the project stays live', async () => {
    const fx = await makeWorkItemFixture();
    await write(fx, 'live');
    await expect(
      projectPhaseService.setProjectPhase(
        { key: fx.projectIdentifier, ctx: fx.ctx, phase: 'developing' },
        async () => true,
      ),
    ).rejects.toBeInstanceOf(ProjectPhaseLockedError);
    expect(await storedPhase(fx.projectId)).toBe('live');
    expect(await read(fx)).toBe('live');
  });

  it('is answered as PHASE_LOCKED by the action when the default seam finds one', async () => {
    const fx = await makeWorkItemFixture();
    await write(fx, 'live');
    actAs(fx, fx.ctx);
    vi.mocked(projectHasReleaseTrain).mockResolvedValueOnce(true);
    expect(await setProjectPhaseAction('developing')).toEqual({ ok: false, code: 'PHASE_LOCKED' });
    expect(await storedPhase(fx.projectId)).toBe('live');
  });

  it('does not happen today: the shipped seam finds no train and the action reverts', async () => {
    const fx = await makeWorkItemFixture();
    await write(fx, 'live');
    actAs(fx, fx.ctx);
    expect(await setProjectPhaseAction('developing')).toEqual({ ok: true, phase: 'developing' });
    expect(await read(fx)).toBe('developing');
  });
});
