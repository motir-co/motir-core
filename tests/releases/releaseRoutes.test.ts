// MOTIR-13853 — the releases routes against real Postgres. Only the session is stubbed.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReleaseCardsReviewDto } from '@/lib/dto/releases';
import type { WorkspaceContext } from '@/lib/workspaces/context';

const session = { current: null as WorkspaceContext | null };
vi.mock('@/lib/workspaces', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workspaces')>();
  return { ...actual, getWorkspaceContext: async () => session.current };
});

import { DELETE, PATCH } from '@/app/api/projects/[key]/releases/[releaseId]/route';
import { GET, POST } from '@/app/api/projects/[key]/releases/route';
import { db } from '@/lib/db';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import { releaseErrorResponse } from '@/lib/releases/errorResponse';
import * as errors from '@/lib/releases/errors';
import { projectMembersService } from '@/lib/services/projectMembersService';
import { releaseService } from '@/lib/services/releaseService';
import { usersService } from '@/lib/services/usersService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { addToProjectAs } from '../helpers/workspaceRoleFixtures';

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const setPhase = (id: string, phase: 'live' | 'developing') =>
  adminDb.project.update({ where: { id }, data: { phase } });

/** A live project, signed in as its admin. */
async function liveProject(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  await setPhase(fx.projectId, 'live');
  session.current = fx.ctx;
  return { ...fx, key: fx.projectIdentifier };
}
type Live = Awaited<ReturnType<typeof liveProject>>;

const BODY = { version: '1.0', releaseDate: '2027-03-01', description: 'Saved views\nDark mode' };
const raw = (body: string) => new Request('http://localhost/x', { method: 'POST', body });
const json = (body: unknown) => raw(JSON.stringify(body));
const at = (key: string, releaseId = '') => ({ params: Promise.resolve({ key, releaseId }) });
const answer = async (res: Response) => ({
  status: res.status,
  body: res.status === 204 ? null : await res.json(),
});
const create = async (p: Live, over: object = {}) =>
  (await (await POST(json({ ...BODY, ...over }), at(p.key))).json()) as ProjectReleaseDto;
const stored = () => adminDb.release.findMany({ orderBy: { id: 'asc' } });

const handlers = (key: string, id: string) => ({
  list: () => GET(json({}), at(key)),
  create: () => POST(json({ ...BODY, version: '9.9' }), at(key)),
  edit: () => PATCH(json({ version: '9.9' }), at(key, id)),
  delete: () => DELETE(json({}), at(key, id)),
});
async function everyAnswer(key: string, id: string) {
  const answers: Record<string, { status: number; body: { code?: string } | null }> = {};
  for (const [name, call] of Object.entries(handlers(key, id)))
    answers[name] = await answer(await call());
  return answers;
}

/** Someone in the workspace of a members-only project, with this role on it or none. */
async function signInAs(p: Live, role: 'member' | null) {
  const user = await usersService.createUser({
    email: `${role ?? 'outsider'}@example.com`,
    password: 'hunter2hunter2',
    name: 'Someone',
  });
  await adminDb.workspaceMembership.create({
    data: { userId: user.id, workspaceId: p.workspaceId, workspaceRole: 'member' },
  });
  await projectMembersService.setAccessMode({
    key: p.key,
    actorUserId: p.ownerId,
    ctx: p.ctx,
    mode: 'members',
  });
  if (role)
    await addToProjectAs({
      key: p.key,
      actorUserId: p.ownerId,
      ctx: p.ctx,
      targetUserId: user.id,
      role,
    });
  session.current = { userId: user.id, workspaceId: p.workspaceId };
}

describe('an admin of a live project', () => {
  it('creates, lists, edits and deletes a release', async () => {
    const p = await liveProject();
    expect(await answer(await GET(json({}), at(p.key)))).toEqual({
      status: 200,
      body: { releases: [] },
    });
    const created = await answer(await POST(json(BODY), at(p.key)));
    const release = {
      id: expect.any(String),
      ...BODY,
      stage: 'planned',
      open: expect.any(Boolean),
    };
    expect(created).toEqual({ status: 201, body: release });
    const { id } = created.body as ProjectReleaseDto;
    expect(await answer(await PATCH(json({ description: null }), at(p.key, id)))).toEqual({
      status: 200,
      body: { ...release, id, description: null },
    });
    await create(p, { version: '0.9', releaseDate: '2027-02-01' });
    const listed = (await answer(await GET(json({}), at(p.key)))).body as {
      releases: ProjectReleaseDto[];
    };
    expect(listed.releases.map((r) => r.version)).toEqual(['0.9', '1.0']);
    expect(await answer(await DELETE(json({}), at(p.key, id)))).toEqual({
      status: 204,
      body: null,
    });
    expect((await stored()).map((r) => r.version)).toEqual(['0.9']);
  });

  it('may leave the description out, and cannot set a stage', async () => {
    const p = await liveProject();
    const release = await create(p, { description: undefined, stage: 'released', other: 1 });
    expect(release).toMatchObject({ description: null, stage: 'planned' });
    const edited = await PATCH(json({ stage: 'released' }), at(p.key, release.id));
    expect(await answer(edited)).toEqual({ status: 200, body: release });
  });
});

describe('a body that cannot be read as a release', () => {
  const unreadable: [string, () => Request][] = [
    ['no JSON', () => raw('{')],
    ['a list', () => json([BODY])],
    ['null', () => json(null)],
    ['text', () => json('1.0')],
    ['a version that is a number', () => json({ ...BODY, version: 1 })],
    ['a null version', () => json({ ...BODY, version: null })],
    ['a date that is a number', () => json({ ...BODY, releaseDate: 20270301 })],
    ['a description that is a list', () => json({ ...BODY, description: ['Saved views'] })],
    ['a NUL in the version', () => json({ ...BODY, version: '1\u0000' })],
    ['a NUL in the date', () => json({ ...BODY, releaseDate: '2027-03-01\u0000' })],
    ['a NUL in the description', () => json({ ...BODY, description: 'a\u0000b' })],
  ];
  const refusal = { status: 400, body: { code: 'BAD_REQUEST', error: expect.any(String) } };

  it.each(unreadable)('%s is a 400 on create and on edit', async (_case, body) => {
    const p = await liveProject();
    const { id } = await create(p, { version: 'kept' });
    const before = await stored();
    expect(await answer(await POST(body(), at(p.key)))).toEqual(refusal);
    expect(await answer(await PATCH(body(), at(p.key, id)))).toEqual(refusal);
    expect(await stored()).toEqual(before);
  });

  it.each(['version', 'releaseDate'])('a create without the %s is a 400', async (field) => {
    const p = await liveProject();
    const body = json({ ...BODY, [field]: undefined });
    expect(await answer(await POST(body, at(p.key)))).toEqual(refusal);
    expect(await stored()).toEqual([]);
  });
});

describe('the refusals', () => {
  it.each([null, 'member'] as const)(
    'a developing project answers 404 to everyone who can browse it (%s)',
    async (role) => {
      const p = await liveProject();
      if (role) await signInAs(p, role);
      await setPhase(p.projectId, 'developing');
      for (const { status, body } of Object.values(await everyAnswer(p.key, 'nope'))) {
        expect([status, body?.code]).toEqual([404, 'PROJECT_NOT_LIVE']);
      }
    },
  );

  it.each(['live', 'developing'] as const)(
    'a %s project the person cannot browse answers as a missing one does',
    async (phase) => {
      const p = await liveProject();
      const { id } = await create(p);
      await signInAs(p, null);
      await setPhase(p.projectId, phase);
      const hidden = await everyAnswer(p.key, id);
      const missing = await everyAnswer('GONE', id);
      for (const answers of [hidden, missing]) {
        for (const { status, body } of Object.values(answers)) {
          expect([status, body?.code]).toEqual([404, 'PROJECT_NOT_FOUND']);
        }
      }
      expect(JSON.stringify(hidden)).not.toContain(p.projectId);
    },
  );

  it('a member reads the same list as an admin, and every write is a 403', async () => {
    const p = await liveProject();
    const { id } = await create(p);
    const asAdmin = await answer(await GET(json({}), at(p.key)));
    const before = await stored();
    await signInAs(p, 'member');
    const { list, ...writes } = await everyAnswer(p.key, id);
    expect(list).toEqual(asAdmin);
    for (const { status, body } of Object.values(writes)) {
      expect([status, body?.code]).toEqual([403, 'NOT_PROJECT_ADMIN']);
    }
    expect(await stored()).toEqual(before);
  });

  it('an id that is no release of the project is a 404, one of another project included', async () => {
    const other = await liveProject('OTHER');
    const elsewhere = await create(other);
    const p = await liveProject();
    for (const id of ['nope', elsewhere.id]) {
      const { edit, delete: removed } = await everyAnswer(p.key, id);
      for (const res of [edit, removed]) {
        expect([res!.status, res!.body?.code]).toEqual([404, 'RELEASE_NOT_FOUND']);
      }
    }
    expect(await adminDb.release.findUnique({ where: { id: elsewhere.id } })).not.toBeNull();
  });

  it('a released release is a 409 and stays as it was', async () => {
    const p = await liveProject();
    const { id } = await create(p);
    await adminDb.release.update({ where: { id }, data: { stage: 'released' } });
    const before = await stored();
    const { edit, delete: removed } = await everyAnswer(p.key, id);
    for (const res of [edit, removed]) {
      expect([res!.status, res!.body?.code]).toEqual([409, 'RELEASE_ALREADY_RELEASED']);
    }
    expect((await stored()).find((r) => r.id === id)).toEqual(before[0]);
  });

  it('a version in use is a 409 that names it, also when two creates arrive together', async () => {
    const p = await liveProject();
    const both = await Promise.all([POST(json(BODY), at(p.key)), POST(json(BODY), at(p.key))]);
    const answers = (await Promise.all(both.map(answer))).sort((a, b) => a.status - b.status);
    const taken = {
      status: 409,
      body: { code: 'RELEASE_VERSION_TAKEN', version: '1.0', error: expect.any(String) },
    };
    expect(answers[0]!.status).toBe(201);
    expect(answers[1]).toEqual(taken);
    const { id } = await create(p, { version: '2.0' });
    expect(await answer(await PATCH(json({ version: ' 1.0 ' }), at(p.key, id)))).toEqual(taken);
  });

  it.each([
    ['RELEASE_VERSION_REQUIRED', { version: ' ' }],
    ['RELEASE_VERSION_TOO_LONG', { version: 'v'.repeat(3000) }],
    ['RELEASE_DATE_INVALID', { releaseDate: '2027-02-30' }],
  ])('%s is a 422 on create and on edit', async (code, over) => {
    const p = await liveProject();
    const { id } = await create(p, { version: 'kept' });
    for (const res of [
      await POST(json({ ...BODY, ...over }), at(p.key)),
      await PATCH(json(over), at(p.key, id)),
    ]) {
      expect(await answer(res)).toMatchObject({ status: 422, body: { code } });
    }
  });

  it('a person who is not signed in gets a 401, and nothing is read or changed', async () => {
    const p = await liveProject();
    const { id } = await create(p);
    const before = await stored();
    session.current = null;
    for (const { status } of Object.values(await everyAnswer(p.key, id))) expect(status).toBe(401);
    expect(await stored()).toEqual(before);
  });

  it('every refusal the service can raise has a status below 500', async () => {
    const { ReleaseNotOpenError, ReleaseCardDoneError, ReleaseMoveUnconfirmedError, ...others } =
      errors;
    const raised = Object.values(others).map(
      (Refusal) => new (Refusal as new (about: string) => Error)('x'),
    );
    expect(raised).toHaveLength(8);
    for (const err of raised) expect(releaseErrorResponse(err)?.status).toBeLessThan(500);

    const nextOpenRelease = {
      id: 'r1',
      version: '1.0',
      releaseDate: '2999-01-01',
      stage: 'planned',
    } as const;
    const cards = [{ id: 'w1', key: 'ACME-1', title: 'Card' }];
    const review = { movesToToDo: cards, parentsToToDo: [] } as unknown as ReleaseCardsReviewDto;
    for (const [err, carried] of [
      [new ReleaseNotOpenError(nextOpenRelease), { nextOpenRelease }],
      [new ReleaseCardDoneError(cards), { cards }],
      [new ReleaseMoveUnconfirmedError(review), { review }],
    ] as const) {
      expect(await answer(releaseErrorResponse(err)!)).toMatchObject({
        status: 409,
        body: { code: err.code, ...carried },
      });
    }
  });

  it('a failure nobody foresaw is not answered as a refusal', async () => {
    const p = await liveProject();
    for (const method of [
      'listReleases',
      'createRelease',
      'updateRelease',
      'deleteRelease',
    ] as const) {
      vi.spyOn(releaseService, method).mockRejectedValue(new Error('the database went away'));
    }
    for (const call of Object.values(handlers(p.key, 'x'))) {
      await expect(call()).rejects.toThrow('the database went away');
    }
  });
});
