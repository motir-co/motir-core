// MOTIR-13853 — the six release-trains handlers against real Postgres. Only the session
// is stubbed; the service is spied on where a test asks whether it was reached.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceContext } from '@/lib/workspaces/context';

const session = { current: null as WorkspaceContext | null };
vi.mock('@/lib/workspaces', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workspaces')>();
  return { ...actual, getWorkspaceContext: async () => session.current };
});

import { PATCH } from '@/app/api/projects/[key]/release-trains/[trainId]/route';
import { POST as ARCHIVE } from '@/app/api/projects/[key]/release-trains/[trainId]/archive/route';
import { POST as PAUSE } from '@/app/api/projects/[key]/release-trains/[trainId]/pause/route';
import { POST as RESUME } from '@/app/api/projects/[key]/release-trains/[trainId]/resume/route';
import { GET, POST } from '@/app/api/projects/[key]/release-trains/route';
import { db } from '@/lib/db';
import type { ReleaseTrainDto } from '@/lib/dto/releaseTrains';
import * as errors from '@/lib/releaseTrains/errors';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { releaseTrainService } from '@/lib/services/releaseTrainService';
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

/** A live project with two repositories, signed in as its admin. */
async function liveProject(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const add = async (name: string) =>
    (await projectRepoSetService.addRow(fx.projectId, { role: 'web', name }, fx.ctx)).id;
  const repos = { web: await add('web'), mobile: await add('mobile') };
  await setPhase(fx.projectId, 'live');
  session.current = fx.ctx;
  return { ...fx, ...repos, key: fx.projectIdentifier };
}
type Live = Awaited<ReturnType<typeof liveProject>>;

const json = (body: unknown) =>
  new Request('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
const at = (key: string, trainId = '') => ({ params: Promise.resolve({ key, trainId }) });

const body = (p: Live, over: object = {}) => ({
  name: 'Web',
  repositoryIds: [p.web],
  cadence: 'monthly',
  nextReleaseDate: '2026-11-03',
  timezone: 'Europe/Amsterdam',
  ...over,
});
const create = async (p: Live, over: object = {}) =>
  (await (await POST(json(body(p, over)), at(p.key))).json()) as ReleaseTrainDto;

type Handler = (key: string, trainId: string) => Promise<Response>;
const writes = (p: Live): Record<string, Handler> => ({
  create: (key) => POST(json(body(p, { repositoryIds: [p.mobile] })), at(key)),
  edit: (key, id) => PATCH(json({ name: 'Renamed' }), at(key, id)),
  pause: (key, id) => PAUSE(json({}), at(key, id)),
  resume: (key, id) => RESUME(json({}), at(key, id)),
  archive: (key, id) => ARCHIVE(json({}), at(key, id)),
});
const everyHandler = (p: Live): Record<string, Handler> => ({
  list: (key) => GET(json({}), at(key)),
  ...writes(p),
});
const answer = async (res: Response) => ({ status: res.status, body: await res.json() });
const spyOnWrites = () =>
  (['createTrain', 'updateTrain', 'pauseTrain', 'resumeTrain', 'archiveTrain'] as const).map(
    (method) => vi.spyOn(releaseTrainService, method),
  );
const stored = async () => [
  await adminDb.releaseTrain.findMany({ orderBy: { id: 'asc' } }),
  await adminDb.release.findMany({ orderBy: { id: 'asc' } }),
  await adminDb.releaseTrainRepository.findMany({ orderBy: { id: 'asc' } }),
];

/** Someone in the workspace, with this role on the project or none at all. */
async function signInAs(p: Live, role: 'member' | 'viewer' | null) {
  const user = await usersService.createUser({
    email: `${role ?? 'outsider'}@example.com`,
    password: 'hunter2hunter2',
    name: 'Someone',
  });
  await adminDb.workspaceMembership.create({
    data: { userId: user.id, workspaceId: p.workspaceId, workspaceRole: role ?? 'member' },
  });
  if (role)
    await addToProjectAs({
      key: p.key,
      actorUserId: p.ctx.userId,
      ctx: p.ctx,
      targetUserId: user.id,
      role,
    });
  session.current = { userId: user.id, workspaceId: p.workspaceId };
}

describe('an admin of a live project', () => {
  it('creates, lists, edits, pauses, resumes and archives a train', async () => {
    const p = await liveProject();
    const created = await answer(await POST(json(body(p)), at(p.key)));
    expect(created.status).toBe(201);
    const train = created.body as ReleaseTrainDto;
    expect(train.releases.map((r) => r.releaseDate)).toEqual([
      '2026-11-03',
      '2026-12-03',
      '2027-01-03',
    ]);

    expect(await answer(await GET(json({}), at(p.key)))).toEqual({
      status: 200,
      body: { trains: [train] },
    });

    const edited = await answer(await PATCH(json({ name: 'Site' }), at(p.key, train.id)));
    expect(edited).toEqual({ status: 200, body: { ...train, name: 'Site' } });

    expect(await answer(await PAUSE(json({}), at(p.key, train.id)))).toMatchObject({
      status: 200,
      body: { paused: true },
    });
    expect(await answer(await RESUME(json({}), at(p.key, train.id)))).toMatchObject({
      status: 200,
      body: { paused: false },
    });

    await adminDb.release.updateMany({ data: { stage: 'released' } });
    expect(await answer(await ARCHIVE(json({}), at(p.key, train.id)))).toMatchObject({
      status: 200,
      body: { id: train.id, archived: true },
    });
    expect((await answer(await GET(json({}), at(p.key)))).body).toEqual({ trains: [] });
  });

  it('reads the project key whatever its case', async () => {
    const p = await liveProject();
    expect((await GET(json({}), at('acme'))).status).toBe(200);
    expect(p.key).toBe('ACME');
  });
});

describe('who may ask', () => {
  it.each(['member', 'viewer'] as const)('a %s reads the trains and writes none', async (role) => {
    const p = await liveProject();
    const train = await create(p);
    await signInAs(p, role);
    const before = await stored();
    const reached = spyOnWrites();

    expect((await answer(await GET(json({}), at(p.key)))).body).toEqual({ trains: [train] });
    for (const [name, call] of Object.entries(writes(p))) {
      expect((await call(p.key, train.id)).status, name).toBe(403);
    }
    // Refused for who is asking, before anything says whether the project is live.
    await setPhase(p.projectId, 'developing');
    for (const [name, call] of Object.entries(writes(p))) {
      expect((await call(p.key, train.id)).status, name).toBe(403);
    }
    for (const method of reached) expect(method).not.toHaveBeenCalled();
    expect(await stored()).toEqual(before);
  });

  it('a project someone cannot see answers every handler as one that does not exist', async () => {
    const p = await liveProject();
    const train = await create(p);
    await adminDb.project.update({ where: { id: p.projectId }, data: { accessMode: 'members' } });
    await signInAs(p, null);
    const before = await stored();

    for (const [name, call] of Object.entries(everyHandler(p))) {
      const hidden = await answer(await call(p.key, train.id));
      const missing = await answer(await call('NOPE', train.id));
      expect(hidden.status, name).toBe(404);
      expect(missing.status, name).toBe(404);
      expect(hidden.body.code, name).toBe(missing.body.code);
    }
    expect(await stored()).toEqual(before);
  });

  it('no session reaches nothing', async () => {
    const p = await liveProject();
    const train = await create(p);
    session.current = null;
    const before = await stored();
    for (const [name, call] of Object.entries(everyHandler(p))) {
      expect((await call(p.key, train.id)).status, name).toBe(401);
    }
    expect(await stored()).toEqual(before);
  });
});

describe('what it answers 404', () => {
  it('a project that is not live, on every handler', async () => {
    const p = await liveProject();
    const train = await create(p);
    await setPhase(p.projectId, 'developing');
    const before = await stored();
    for (const [name, call] of Object.entries(everyHandler(p))) {
      const res = await answer(await call(p.key, train.id));
      expect([res.status, res.body.code], name).toEqual([404, 'PROJECT_NOT_LIVE']);
    }
    expect(await stored()).toEqual(before);
  });

  it('a train of another project, and one that does not exist', async () => {
    const other = await liveProject('OTHER');
    const foreign = await create(other);
    const p = await liveProject();
    const before = await stored();
    const { edit, pause, resume, archive } = writes(p);
    for (const call of [edit!, pause!, resume!, archive!]) {
      for (const id of [foreign.id, 'missing']) {
        const res = await answer(await call(p.key, id));
        expect([res.status, res.body.code]).toEqual([404, 'RELEASE_TRAIN_NOT_FOUND']);
      }
    }
    expect(await stored()).toEqual(before);
  });
});

it.each(['not json', '[]', 'null', '"text"'])('answers 400 to the body %s', async (raw) => {
  const p = await liveProject();
  const train = await create(p);
  const reached = spyOnWrites();
  const request = () => new Request('http://localhost/x', { method: 'POST', body: raw });
  for (const res of [
    await POST(request(), at(p.key)),
    await PATCH(request(), at(p.key, train.id)),
  ]) {
    expect(await answer(res)).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } });
  }
  for (const method of reached) expect(method).not.toHaveBeenCalled();
});

describe('the refusals', () => {
  it('names the repository and the train that holds it', async () => {
    const p = await liveProject();
    await create(p);
    const before = await stored();
    expect(await answer(await POST(json(body(p, { name: 'Two' })), at(p.key)))).toMatchObject({
      status: 409,
      body: { code: 'RELEASE_TRAIN_REPOSITORY_TAKEN', repository: 'web', train: 'Web' },
    });
    expect(await stored()).toEqual(before);
  });

  it('names the version and both dates of a calendar collision', async () => {
    const p = await liveProject();
    expect(
      await answer(
        await POST(json(body(p, { cadence: 'weekly', nextReleaseDate: '2026-11-03' })), at(p.key)),
      ),
    ).toMatchObject({
      status: 422,
      body: {
        code: 'RELEASE_TRAIN_CALENDAR_VERSION_COLLISION',
        version: '2026.11',
        firstDate: '2026-11-03',
        secondDate: '2026-11-10',
      },
    });
    expect(await adminDb.releaseTrain.count()).toBe(0);
  });

  it('refuses to archive a train with a release still to go out', async () => {
    const p = await liveProject();
    const train = await create(p);
    expect(await answer(await ARCHIVE(json({}), at(p.key, train.id)))).toMatchObject({
      status: 409,
      body: { code: 'RELEASE_TRAIN_ARCHIVE_BLOCKED' },
    });
  });

  it.each([
    [{}, 'RELEASE_TRAIN_INVALID_NAME'],
    [{ name: 'A' }, 'RELEASE_TRAIN_INVALID_CADENCE'],
  ])('leaves a wrong field to the service: %j', async (raw, code) => {
    const p = await liveProject();
    expect(await answer(await POST(json(raw), at(p.key)))).toMatchObject({
      status: 422,
      body: { code },
    });
  });

  it.each([
    [new errors.ReleaseTrainRepositoryRequiredError(), 422],
    [new errors.ReleaseTrainUnknownRepositoryError('r'), 422],
    [new errors.ReleaseTrainInvalidCadenceError(), 422],
    [new errors.ReleaseTrainInvalidReleaseDateError(), 422],
    [new errors.ReleaseTrainInvalidTimezoneError(), 422],
    [new errors.ReleaseTrainInvalidVersionError(), 422],
    [new errors.ReleaseTrainScheduleUnboundedError('2000-01-01'), 422],
    [new errors.ReleaseTrainDuplicateReleaseDateError('t', '2026-11-03'), 409],
  ])('maps $code', async (refusal, status) => {
    const p = await liveProject();
    vi.spyOn(releaseTrainService, 'createTrain').mockRejectedValue(refusal);
    expect(await answer(await POST(json(body(p)), at(p.key)))).toEqual({
      status,
      body: { code: refusal.code, error: refusal.message },
    });
  });

  it('lets anything that is not a refusal through', async () => {
    const p = await liveProject();
    vi.spyOn(releaseTrainService, 'listTrains').mockRejectedValue(new Error('boom'));
    await expect(GET(json({}), at(p.key))).rejects.toThrow('boom');
  });
});
