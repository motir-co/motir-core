import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma, Release } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import type { ProjectPhase } from '@/lib/dto/projects';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import { projectMembersService } from '@/lib/services/projectMembersService';
import { projectPhaseService } from '@/lib/services/projectPhaseService';
import { usersService } from '@/lib/services/usersService';
import { withWorkspaceContext, type WorkspaceContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { createTestProject } from '../../fixtures/projectFixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import { lockWaiters } from '../../helpers/lockWaiters';
import { addToProjectAs } from '../../helpers/workspaceRoleFixtures';

// MOTIR-13856 — a project's releases assembled, against a real Postgres: requests to the
// release addresses and phase changes through the phase service, and then the stored rows.
//
// Mocked: the signed-in session, which a route reads as a workspace context (no cookies
// here). The rest is the product's own, on its restricted database role; `adminDb`, the
// owner, only prepares rows and reads them back.
//
// ── OVERLAP ─────────────────────────────────────────────────────────────────
// Every write takes the project's row first. So a third transaction holds that row until
// the database shows each writer WAITING (`lockWaiters`), and only then lets go. A writer
// that did not wait fails the poll, so a run with no overlap is never green. Postgres
// serves the waiters of one row in the order they came.

const session = vi.hoisted(() => ({ current: null as WorkspaceContext | null }));
vi.mock('@/lib/workspaces', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspaces')>()),
  getWorkspaceContext: async () => session.current,
}));

import { DELETE, PATCH } from '@/app/api/projects/[key]/releases/[releaseId]/route';
import { GET, POST } from '@/app/api/projects/[key]/releases/route';

beforeEach(async () => {
  await truncateAuthTables();
  session.current = null;
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── Who and where ───────────────────────────────────────────────────────────

interface Project {
  id: string;
  key: string;
  /** Its administrator. */
  ctx: WorkspaceContext;
}

const phaseTo = (id: string, phase: ProjectPhase) =>
  adminDb.project.update({ where: { id }, data: { phase } });

async function project(
  identifier = 'ACME',
  phase: ProjectPhase = 'live',
): Promise<Project & { fx: WorkItemFixture }> {
  const fx = await makeWorkItemFixture({
    name: `${identifier} ${crypto.randomUUID()}`,
    identifier,
  });
  await phaseTo(fx.projectId, phase);
  return { id: fx.projectId, key: fx.projectIdentifier, ctx: fx.ctx, fx };
}

/** Another live project in the same workspace, with the same administrator. */
async function sibling(of: Project, identifier = 'NEXT'): Promise<Project> {
  const row = await createTestProject({
    workspaceId: of.ctx.workspaceId,
    actorUserId: of.ctx.userId,
    name: identifier,
    identifier,
  });
  await phaseTo(row.id, 'live');
  return { id: row.id, key: row.identifier, ctx: of.ctx };
}

/** In the workspace: a member of the project, or someone it is closed to. */
async function person(p: Project, standing: 'member' | 'closed out'): Promise<WorkspaceContext> {
  const user = await usersService.createUser({
    email: `${crypto.randomUUID()}@example.com`,
    password: 'hunter2hunter2',
    name: standing,
  });
  await adminDb.workspaceMembership.create({
    data: { userId: user.id, workspaceId: p.ctx.workspaceId, workspaceRole: 'member' },
  });
  const at = { key: p.key, actorUserId: p.ctx.userId, ctx: p.ctx };
  await projectMembersService.setAccessMode({ ...at, mode: 'members' });
  if (standing === 'member') {
    await addToProjectAs({ ...at, targetUserId: user.id, role: 'member' });
  }
  return { userId: user.id, workspaceId: p.ctx.workspaceId };
}

// ── Requests, as one person ─────────────────────────────────────────────────

const BODY = { version: '1.0', releaseDate: '2027-03-31', description: 'Saved views\nDark mode' };

async function send(
  as: WorkspaceContext | null,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  key: string,
  { id = '', body }: { id?: string; body?: unknown } = {},
) {
  session.current = as;
  const req = new Request(`http://localhost/api/projects/${key}/releases/${id}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const params = Promise.resolve({ key, releaseId: id });
  const res = await { GET, POST, PATCH, DELETE }[method](req, { params });
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text) };
}
const create = (p: Project, over: object = {}) =>
  send(p.ctx, 'POST', p.key, { body: { ...BODY, ...over } });
const edit = (p: Project, id: string, body: object) => send(p.ctx, 'PATCH', p.key, { id, body });
const remove = (p: Project, id: string) => send(p.ctx, 'DELETE', p.key, { id });
const list = async (p: Project, as: WorkspaceContext = p.ctx) => {
  const { status, body } = await send(as, 'GET', p.key);
  expect(status).toBe(200);
  return body.releases as ProjectReleaseDto[];
};

/** Each of the four operations, well formed, naming the release `id`. */
const everyOperation = (as: WorkspaceContext | null, key: string, id: string) => [
  () => send(as, 'GET', key),
  ...everyWrite(as, key, id),
];
const everyWrite = (as: WorkspaceContext | null, key: string, id: string) => [
  () => send(as, 'POST', key, { body: { ...BODY, version: '9.9' } }),
  () => send(as, 'PATCH', key, { id, body: { version: '9.9' } }),
  () => send(as, 'DELETE', key, { id }),
];

const refused = (status: number, code: string) => ({
  status,
  body: expect.objectContaining({ code }),
});
const changePhase = (p: Project, phase: ProjectPhase) =>
  projectPhaseService.setProjectPhase({ key: p.key, ctx: p.ctx, phase });

// ── What is stored ──────────────────────────────────────────────────────────

const stored = (where: Prisma.ReleaseWhereInput = {}) =>
  adminDb.release.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const phaseOf = async (p: Project) =>
  (await adminDb.project.findUniqueOrThrow({ where: { id: p.id } })).phase;

/** Nothing in this story marks a release released, so the row is written as it will be. */
const store = (p: Project, over: Partial<Release> = {}) =>
  adminDb.release.create({
    data: {
      projectId: p.id,
      workspaceId: p.ctx.workspaceId,
      version: over.version ?? '1.0',
      releaseDate: over.releaseDate ?? new Date('2027-03-31'),
      description: over.description ?? 'As stored',
      stage: over.stage ?? 'planned',
      ...(over.createdAt ? { createdAt: over.createdAt } : {}),
    },
  });

/** Run `act`, and prove that it changed no stored release. */
async function changingNothing<T>(act: () => Promise<T>): Promise<T> {
  const before = await stored();
  const answer = await act();
  expect(await stored()).toEqual(before);
  return answer;
}

/**
 * Hold the project's row while `writers` are sent one after the other, each only once the
 * ones before it are seen waiting. Then run `first` in the holding transaction and let go.
 */
async function whileHeld<T extends unknown[]>(
  p: Project,
  writers: { [K in keyof T]: () => Promise<T[K]> },
  first: (tx: Prisma.TransactionClient) => Promise<unknown> = async () => {},
): Promise<T> {
  const sent: Promise<unknown>[] = [];
  await adminDb.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM project WHERE id = ${p.id} FOR UPDATE`;
      for (const writer of writers) {
        const answer = writer();
        answer.catch(() => {}); // awaited below
        sent.push(answer);
        await expect.poll(() => lockWaiters(), { timeout: 10_000 }).toBe(sent.length);
      }
      await first(tx);
    },
    { timeout: 30_000 },
  );
  return (await Promise.all(sent)) as T;
}

describe('the ground the suite stands on', () => {
  it('runs the product on a role the tenancy policies bind', async () => {
    const { ctx } = await project();
    const [role] = await withWorkspaceContext(
      ctx,
      (tx) => tx.$queryRaw<{ free: boolean }[]>`
        SELECT (rolsuper OR rolbypassrls) AS free FROM pg_roles WHERE rolname = current_user`,
    );
    expect(role).toEqual({ free: false });
  });
});

describe('an administrator keeps the releases of a live project', () => {
  it('a create stores one planned release, which the list then answers', async () => {
    const p = await project();
    const made = await create(p);
    expect(made.status).toBe(201);
    expect(await stored()).toEqual([
      expect.objectContaining({
        id: made.body.id,
        projectId: p.id,
        workspaceId: p.ctx.workspaceId,
        version: '1.0',
        releaseDate: new Date('2027-03-31T00:00:00.000Z'),
        description: 'Saved views\nDark mode',
        stage: 'planned',
      }),
    ]);
    expect(await list(p)).toEqual([
      { id: made.body.id, ...BODY, stage: 'planned', open: expect.any(Boolean) },
    ]);
  });

  it('an edit changes that release and no other', async () => {
    const p = await project();
    const target = await store(p);
    const other = await store(p, { version: '2.0' });
    const answer = await edit(p, target.id, {
      version: '1.1',
      releaseDate: '2027-04-15',
      description: null,
    });
    expect(answer.status).toBe(200);
    expect(await stored()).toEqual([
      {
        ...target,
        version: '1.1',
        releaseDate: new Date('2027-04-15T00:00:00.000Z'),
        description: null,
        updatedAt: expect.any(Date),
      },
      other,
    ]);
  });

  it('a delete removes that release and no other', async () => {
    const p = await project();
    const target = await store(p);
    const other = await store(p, { version: '2.0' });
    expect(await remove(p, target.id)).toEqual({ status: 204, body: null });
    expect(await stored()).toEqual([other]);
  });

  it('lists planned first, soonest first, then released, latest first', async () => {
    const p = await project();
    const day = (date: string) => new Date(date);
    const made = (minute: number) => new Date(Date.UTC(2027, 0, 1, 0, minute));
    await store(p, { version: 'r-jan', releaseDate: day('2027-01-10'), stage: 'released' });
    await store(p, { version: 'p-apr', releaseDate: day('2027-04-01') });
    // The later-created of the two stored first, so the order is the creation's.
    await store(p, { version: 'p-mar-2', releaseDate: day('2027-03-01'), createdAt: made(2) });
    await store(p, { version: 'r-feb', releaseDate: day('2027-02-10'), stage: 'released' });
    await store(p, { version: 'p-mar-1', releaseDate: day('2027-03-01'), createdAt: made(1) });
    expect((await list(p)).map((release) => release.version)).toEqual([
      'p-mar-1',
      'p-mar-2',
      'p-apr',
      'r-feb',
      'r-jan',
    ]);
  });
});

describe('a version is used once in a project', () => {
  it.each(['planned', 'released'] as const)('when the first is %s', async (stage) => {
    const p = await project();
    await store(p, { stage });
    const other = await store(p, { version: '2.0' });
    const taken = {
      status: 409,
      body: expect.objectContaining({ code: 'RELEASE_VERSION_TAKEN', version: '1.0' }),
    };
    expect(await changingNothing(() => create(p, { version: ' 1.0 ' }))).toEqual(taken);
    expect(await changingNothing(() => edit(p, other.id, { version: '1.0' }))).toEqual(taken);
  });

  it('when two creates of it overlap', async () => {
    const p = await project();
    const twice = () => create(p, { version: '2.0' });
    const answers = await whileHeld(p, [twice, twice]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(answers.find((answer) => answer.status === 409)).toEqual(
      refused(409, 'RELEASE_VERSION_TAKEN'),
    );
    const winner = answers.find((answer) => answer.status === 201)!.body.id;
    expect((await stored()).map((row) => [row.id, row.version])).toEqual([[winner, '2.0']]);
  });

  it('and again in every other project, of this workspace or another', async () => {
    const p = await project();
    const projects = [p, await sibling(p), await project('ELSE')];
    for (const one of projects) expect((await create(one)).status).toBe(201);
    for (const one of projects) {
      expect((await stored({ projectId: one.id })).map((row) => row.version)).toEqual(['1.0']);
    }
  });
});

describe('a released release stays as it is', () => {
  it('when it went out before', async () => {
    const p = await project();
    const out = await store(p, { stage: 'released' });
    const gone = refused(409, 'RELEASE_ALREADY_RELEASED');
    expect(await changingNothing(() => edit(p, out.id, { version: '3.0' }))).toEqual(gone);
    expect(await changingNothing(() => remove(p, out.id))).toEqual(gone);
  });

  it.each([
    ['edit', (p: Project, id: string) => edit(p, id, { version: '3.0', description: null })],
    ['delete', remove],
  ])('when it goes out while the %s is waiting', async (_name, act) => {
    const p = await project();
    const planned = await store(p);
    let out!: Release;
    const [answer] = await whileHeld(p, [() => act(p, planned.id)], async (tx) => {
      out = await tx.release.update({ where: { id: planned.id }, data: { stage: 'released' } });
    });
    expect(answer).toEqual(refused(409, 'RELEASE_ALREADY_RELEASED'));
    expect(out).toMatchObject({ version: '1.0', description: 'As stored', stage: 'released' });
    expect(await stored()).toEqual([out]);
  });
});

describe('who is refused, and what stays', () => {
  it('a developing project has no releases, to an admin and a member alike', async () => {
    const p = await project('ACME', 'developing');
    const elsewhere = await store(await sibling(p));
    for (const as of [p.ctx, await person(p, 'member')]) {
      for (const operation of everyOperation(as, p.key, elsewhere.id)) {
        expect(await operation()).toEqual(refused(404, 'PROJECT_NOT_LIVE'));
      }
    }
    expect(await stored()).toEqual([elsewhere]);
  });

  it('a member reads what the admin reads and writes nothing', async () => {
    const p = await project();
    await store(p, { version: 'later', releaseDate: new Date('2027-05-01') });
    const release = await store(p);
    await store(p, { version: '0.9', stage: 'released' });
    const member = await person(p, 'member');

    const seen = await list(p);
    expect(seen.map((one) => one.version)).toEqual(['1.0', 'later', '0.9']);
    expect(await list(p, member)).toEqual(seen);
    for (const write of everyWrite(member, p.key, release.id)) {
      expect(await changingNothing(write)).toEqual(refused(403, 'NOT_PROJECT_ADMIN'));
    }
  });

  it('to another workspace, and to someone it is closed to, the project is missing', async () => {
    const p = await project();
    const release = await store(p);
    const stranger = (await project('ELSE')).ctx;
    for (const as of [stranger, await person(p, 'closed out')]) {
      for (const operation of everyOperation(as, p.key, release.id)) {
        expect(await changingNothing(operation)).toEqual(refused(404, 'PROJECT_NOT_FOUND'));
      }
    }
  });

  it('two workspaces with the same key each read their own', async () => {
    const [one, two] = [await project('SAME'), await project('SAME')];
    expect(one.key).toBe(two.key);
    const [first, second] = [await store(one), await store(two)];
    expect((await list(one)).map((release) => release.id)).toEqual([first.id]);
    expect((await list(two)).map((release) => release.id)).toEqual([second.id]);
  });

  it('a release is not reached through a project it does not belong to', async () => {
    const p = await project();
    await store(p);
    const others = [await store(await sibling(p)), await store(await project('ELSE'))];
    const missing = refused(404, 'RELEASE_NOT_FOUND');
    for (const { id } of others) {
      expect(await changingNothing(() => edit(p, id, { version: '3.0' }))).toEqual(missing);
      expect(await changingNothing(() => remove(p, id))).toEqual(missing);
    }
  });

  it('values no release can have are refused on a create and on an edit', async () => {
    const p = await project();
    const release = await store(p);
    for (const [method, id] of [['POST'], ['PATCH', release.id]] as const) {
      const sending = (body: unknown) =>
        changingNothing(() => send(p.ctx, method, p.key, { id, body }));
      expect(await sending({ ...BODY, version: '  ' })).toEqual(
        refused(422, 'RELEASE_VERSION_REQUIRED'),
      );
      expect(await sending({ ...BODY, version: '5.0', releaseDate: '2027-02-30' })).toEqual(
        refused(422, 'RELEASE_DATE_INVALID'),
      );
      expect((await sending(['1.0'])).status).toBe(400);
    }
  });

  it('nobody signed in reads or writes anything', async () => {
    const p = await project();
    const release = await store(p);
    for (const operation of everyOperation(null, p.key, release.id)) {
      expect((await changingNothing(operation)).status).toBe(401);
    }
  });
});

describe('a project with a release is never Developing', () => {
  const LOCKED = { code: 'PROJECT_PHASE_LOCKED' };

  it('goes back when it has none, whatever its neighbour has', async () => {
    const p = await project();
    const neighbour = await store(await sibling(p));
    await changePhase(p, 'developing');
    expect(await phaseOf(p)).toBe('developing');
    expect(await stored()).toEqual([neighbour]);
  });

  it.each(['planned', 'released'] as const)('stays Live with one that is %s', async (stage) => {
    const p = await project();
    await store(p, { stage });
    await changingNothing(() => expect(changePhase(p, 'developing')).rejects.toMatchObject(LOCKED));
    expect(await phaseOf(p)).toBe('live');
  });

  it('goes back once its last release is deleted', async () => {
    const p = await project();
    const release = await store(p);
    expect((await remove(p, release.id)).status).toBe(204);
    await changePhase(p, 'developing');
    expect(await phaseOf(p)).toBe('developing');
  });

  /** The phase change's outcome, as a value, so both writers can be awaited together. */
  const goingBack = (p: Project) => () =>
    changePhase(p, 'developing').then(
      () => 'saved',
      (err: unknown) => err,
    );

  it('a create ruled on before the change keeps it Live', async () => {
    const p = await project();
    const [created, change] = await whileHeld(p, [() => create(p), goingBack(p)]);
    expect(created.status).toBe(201);
    expect(change).toMatchObject(LOCKED);
    expect(await phaseOf(p)).toBe('live');
    expect((await stored({ projectId: p.id })).map((row) => row.id)).toEqual([created.body.id]);
  });

  it('a create ruled on after the change finds no live project', async () => {
    const p = await project();
    const [change, created] = await whileHeld(p, [goingBack(p), () => create(p)]);
    expect(change).toBe('saved');
    expect(created).toEqual(refused(404, 'PROJECT_NOT_LIVE'));
    expect(await phaseOf(p)).toBe('developing');
    expect(await stored()).toEqual([]);
  });
});
