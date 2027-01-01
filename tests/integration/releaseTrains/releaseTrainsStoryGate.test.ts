import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceContext } from '@/lib/workspaces/context';

// MOTIR-13856 — the release trains assembled over a real Postgres: the schedule, the
// refusals, pause, resume and archive, the train-presence seam under the phase write, and
// the hourly job. The cases reach them by the addresses the room calls, and read what was
// stored back from the tables.
//
// The one stand-in is the session: a route test has no cookies.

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
import { jobDefinitions } from '@/lib/jobs/registry';
import { ProjectPhaseLockedError } from '@/lib/projects/errors';
import { projectHasReleaseTrain } from '@/lib/releaseTrains/releaseTrainPresence';
import { releaseTrainRepository } from '@/lib/repositories/releaseTrainRepository';
import { projectPhaseService } from '@/lib/services/projectPhaseService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { releaseTrainService } from '@/lib/services/releaseTrainService';
import type { ReleaseTrainSweepSummary } from '@/lib/services/releaseTrainSweepService';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture } from '../../fixtures/workItemFixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../../helpers/db';
import { JobTestEngine } from '../../helpers/jobs';

beforeEach(async () => {
  await truncateAuthTables(adminDb);
  await truncateJobRuns();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** A live project with a web and a mobile repository, signed in as its admin. */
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

const setPhase = (id: string, phase: 'live' | 'developing') =>
  adminDb.project.update({ where: { id }, data: { phase } });
const storedPhase = async (p: Live) =>
  (await adminDb.project.findUniqueOrThrow({ where: { id: p.projectId } })).phase;

const at = (p: Live, trainId = '') => ({ params: Promise.resolve({ key: p.key, trainId }) });
const json = (body: object = {}) =>
  new Request('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
const answer = async (res: Response) => ({ status: res.status, body: await res.json() });

const WEB = {
  name: 'Web',
  cadence: 'monthly',
  nextReleaseDate: '2026-11-03',
  timezone: 'Europe/Amsterdam',
};
const post = async (p: Live, over: object = {}) =>
  answer(await POST(json({ ...WEB, repositoryIds: [p.web], ...over }), at(p)));
const create = async (p: Live, over: object = {}) => {
  const { status, body } = await post(p, over);
  expect(status).toBe(201);
  return body as ReleaseTrainDto;
};
const edit = async (p: Live, trainId: string, body: object) =>
  answer(await PATCH(json(body), at(p, trainId)));
const pause = async (p: Live, trainId: string) => answer(await PAUSE(json(), at(p, trainId)));
const resume = async (p: Live, trainId: string) => answer(await RESUME(json(), at(p, trainId)));
const archive = async (p: Live, trainId: string) => answer(await ARCHIVE(json(), at(p, trainId)));
const list = async (p: Live) => answer(await GET(json(), at(p)));

const rows = (trainId?: string) =>
  adminDb.release.findMany({
    where: trainId ? { trainId } : {},
    orderBy: [{ trainId: 'asc' }, { releaseDate: 'asc' }],
  });
/** What the train's stored releases say, in date order. */
const calendar = async (trainId: string) =>
  (await rows(trainId)).map(
    (r) => `${r.version} ${r.releaseDate.toISOString().slice(0, 10)} ${r.stage}`,
  );
const everything = async () => [
  await adminDb.releaseTrain.findMany({ orderBy: { id: 'asc' } }),
  await rows(),
  await adminDb.releaseTrainRepository.findMany({ orderBy: { id: 'asc' } }),
];
/** Mark the train's earliest `count` planned releases gone out: no code here does it yet. */
const goOut = async (trainId: string, count = 1) => {
  const planned = await adminDb.release.findMany({
    where: { trainId, stage: 'planned' },
    orderBy: { releaseDate: 'asc' },
    take: count,
  });
  await adminDb.release.updateMany({
    where: { id: { in: planned.map((r) => r.id) } },
    data: { stage: 'released' },
  });
};
const sweep = async () => {
  const job = jobDefinitions.find((d) => d.id === 'system.release-trains-recalculate');
  const { result } = await new JobTestEngine({ function: job! }).execute();
  return result as ReleaseTrainSweepSummary;
};

describe('the next three releases', () => {
  it.each([
    [
      'monthly, in Amsterdam',
      {},
      ['2026.11 2026-11-03', '2026.12 2026-12-03', '2027.01 2027-01-03'],
    ],
    [
      'quarterly',
      { cadence: 'quarterly', nextReleaseDate: '2026-11-15' },
      ['2026.11 2026-11-15', '2027.02 2027-02-15', '2027.05 2027-05-15'],
    ],
    [
      'weekly, across the clock change of 28 March 2027',
      {
        cadence: 'weekly',
        nextReleaseDate: '2027-03-20',
        versionScheme: 'semantic',
        version: '2.4.0',
      },
      ['2.4.0 2027-03-20', '2.4.0 2027-03-27', '2.4.0 2027-04-03'],
    ],
    [
      'every 5 weeks',
      { cadence: 'every_n_weeks', cadenceWeeks: 5 },
      ['2026.11 2026-11-03', '2026.12 2026-12-08', '2027.01 2027-01-12'],
    ],
    [
      'monthly, in a zone behind UTC',
      { nextReleaseDate: '2027-01-01', timezone: 'America/Los_Angeles' },
      ['2027.01 2027-01-01', '2027.02 2027-02-01', '2027.03 2027-03-01'],
    ],
  ])('%s', async (_name, over, expected) => {
    const p = await liveProject();
    const train = await create(p, over);
    expect(await calendar(train.id)).toEqual(expected.map((release) => `${release} planned`));
    expect(train.releases.map((r) => `${r.version} ${r.releaseDate}`)).toEqual(expected);
  });
});

describe('two releases of one calendar version', () => {
  it('refuse an edit to weekly, and leave the train as it was', async () => {
    const p = await liveProject();
    const train = await create(p);
    const before = await everything();
    const refused = await edit(p, train.id, { cadence: 'weekly' });
    expect(refused).toMatchObject({
      status: 422,
      body: {
        code: 'RELEASE_TRAIN_CALENDAR_VERSION_COLLISION',
        version: '2026.11',
        firstDate: '2026-11-03',
        secondDate: '2026-11-10',
      },
    });
    expect(refused.body.error).toContain('semantic or the free-name');
    expect(await everything()).toEqual(before);
  });

  it.each([
    [2, '2026-11-03', '2026.11', '2026-11-03', '2026-11-17'],
    // Its first three dates fall in three different months: the fifth and sixth do not.
    [4, '2027-01-10', '2027.05', '2027-05-02', '2027-05-30'],
  ])(
    'refuse every %i weeks from %s, and store nothing',
    async (cadenceWeeks, nextReleaseDate, version, firstDate, secondDate) => {
      const p = await liveProject();
      const refused = await post(p, { cadence: 'every_n_weeks', cadenceWeeks, nextReleaseDate });
      expect(refused).toMatchObject({ status: 422, body: { version, firstDate, secondDate } });
      expect(refused.body.error).toContain('semantic or the free-name');
      expect(await everything()).toEqual([[], [], []]);
    },
  );

  it('do not happen on the semantic and the free-name schemes', async () => {
    const p = await liveProject();
    const schemes = [
      { versionScheme: 'semantic', version: '2.4.0', repositoryIds: [p.web] },
      { versionScheme: 'free_name', version: 'Aurora', repositoryIds: [p.mobile] },
    ];
    for (const scheme of schemes) {
      const train = await create(p, { ...scheme, cadence: 'weekly' });
      expect(await calendar(train.id)).toEqual(
        ['2026-11-03', '2026-11-10', '2026-11-17'].map((d) => `${scheme.version} ${d} planned`),
      );
    }
  });
});

describe('a train’s repositories', () => {
  it('are required', async () => {
    const p = await liveProject();
    expect(await post(p, { repositoryIds: [] })).toMatchObject({
      status: 422,
      body: { code: 'RELEASE_TRAIN_REPOSITORY_REQUIRED' },
    });
    expect(await everything()).toEqual([[], [], []]);
  });

  it('belong to one active train, which the refusal names', async () => {
    const p = await liveProject();
    await create(p);
    const before = await everything();
    expect(await post(p, { name: 'Mobile' })).toMatchObject({
      status: 409,
      body: { code: 'RELEASE_TRAIN_REPOSITORY_TAKEN', repository: 'web', train: 'Web' },
    });
    expect(await everything()).toEqual(before);
    await create(p, { name: 'Mobile', repositoryIds: [p.mobile] });
  });

  it('are free again once their train is archived', async () => {
    const p = await liveProject();
    const old = await create(p);
    await goOut(old.id, 3);
    expect((await archive(p, old.id)).status).toBe(200);
    const next = await create(p, { name: 'Web 2' });
    expect(await calendar(next.id)).toHaveLength(3);
  });
});

describe('a release that has gone out', () => {
  it('keeps its date and version when the train is edited', async () => {
    const p = await liveProject();
    const train = await create(p);
    await goOut(train.id);
    const edited = await edit(p, train.id, {
      cadence: 'quarterly',
      nextReleaseDate: '2027-02-03',
    });
    expect(edited.status).toBe(200);
    expect(await calendar(train.id)).toEqual([
      '2026.11 2026-11-03 released',
      '2027.02 2027-02-03 planned',
      '2027.05 2027-05-03 planned',
      '2027.08 2027-08-03 planned',
    ]);
  });

  it('is replaced by the next one when the train is topped up', async () => {
    const p = await liveProject();
    const train = await create(p);
    await goOut(train.id);
    await releaseTrainService.topUpTrainSchedule({
      workspaceId: p.workspaceId,
      trainId: train.id,
    });
    expect(await calendar(train.id)).toEqual([
      '2026.11 2026-11-03 released',
      '2026.12 2026-12-03 planned',
      '2027.01 2027-01-03 planned',
      '2027.02 2027-02-03 planned',
    ]);
  });
});

describe('pause, resume and archive', () => {
  it('a paused train keeps what it has and gets no more until it is resumed', async () => {
    const p = await liveProject();
    const train = await create(p);
    const before = await rows();
    expect((await pause(p, train.id)).body).toMatchObject({ paused: true });
    expect(await rows()).toEqual(before);

    await goOut(train.id);
    const short = await rows();
    await sweep();
    expect(await rows()).toEqual(short);

    expect((await resume(p, train.id)).body).toMatchObject({ paused: false });
    expect(await calendar(train.id)).toEqual([
      '2026.11 2026-11-03 released',
      '2026.12 2026-12-03 planned',
      '2027.01 2027-01-03 planned',
      '2027.02 2027-02-03 planned',
    ]);
  });

  it('a train with a release still to go out is not archived', async () => {
    const p = await liveProject();
    const train = await create(p);
    await goOut(train.id, 2);
    const before = await everything();
    expect(await archive(p, train.id)).toMatchObject({
      status: 409,
      body: { code: 'RELEASE_TRAIN_ARCHIVE_BLOCKED' },
    });
    expect(await everything()).toEqual(before);
    expect((await list(p)).body.trains).toHaveLength(1);
  });

  it('a train whose releases have all gone out is, and the project keeps them', async () => {
    const p = await liveProject();
    const train = await create(p);
    await pause(p, train.id);
    await goOut(train.id, 3);
    const before = await rows();
    expect((await archive(p, train.id)).status).toBe(200);
    expect(await rows()).toEqual(before);
    expect(await list(p)).toEqual({ status: 200, body: { trains: [] } });
    expect((await pause(p, train.id)).status).toBe(404);
  });
});

it('a developing project answers 404 at all six addresses and stores nothing', async () => {
  const p = await liveProject();
  await setPhase(p.projectId, 'developing');
  for (const res of [
    await list(p),
    await post(p),
    await edit(p, 'any', { name: 'Other' }),
    await pause(p, 'any'),
    await resume(p, 'any'),
    await archive(p, 'any'),
  ]) {
    expect(res).toMatchObject({ status: 404, body: { code: 'PROJECT_NOT_LIVE' } });
  }
  expect(await everything()).toEqual([[], [], []]);
});

describe('taking a live project back to developing', () => {
  const hasTrain = (p: Live) =>
    withWorkspaceContext(p.ctx, (tx) => projectHasReleaseTrain(p.projectId, tx));
  const revert = (p: Live) =>
    projectPhaseService.setProjectPhase({ key: p.key, ctx: p.ctx, phase: 'developing' });

  it('works while it has no train', async () => {
    const p = await liveProject();
    expect(await hasTrain(p)).toBe(false);
    await revert(p);
    expect(await storedPhase(p)).toBe('developing');
  });

  it.each(['active', 'archived'])('is refused with an %s train', async (state) => {
    const p = await liveProject();
    const train = await create(p);
    if (state === 'archived') {
      await goOut(train.id, 3);
      expect((await archive(p, train.id)).status).toBe(200);
    }
    expect(await hasTrain(p)).toBe(true);
    await expect(revert(p)).rejects.toBeInstanceOf(ProjectPhaseLockedError);
    expect(await storedPhase(p)).toBe('live');
  });
});

describe('the hourly job', () => {
  it('tops up the active train, and writes nothing for the other three', async () => {
    const other = await liveProject('BUILD');
    const notLive = await create(other);
    await goOut(notLive.id, 2);
    await setPhase(other.projectId, 'developing');

    const p = await liveProject();
    const archived = await create(p);
    await goOut(archived.id, 3);
    await archive(p, archived.id);
    const active = await create(p);
    await goOut(active.id, 2);
    const paused = await create(p, { name: 'Mobile', repositoryIds: [p.mobile] });
    await pause(p, paused.id);
    await goOut(paused.id, 2);
    const untouched = async () => [
      await rows(notLive.id),
      await rows(archived.id),
      await rows(paused.id),
    ];
    const before = await untouched();

    expect(await sweep()).toMatchObject({ trainsToppedUp: 1, trainsSkipped: 2, trainsFailed: 0 });
    expect(await calendar(active.id)).toEqual([
      '2026.11 2026-11-03 released',
      '2026.12 2026-12-03 released',
      '2027.01 2027-01-03 planned',
      '2027.02 2027-02-03 planned',
      '2027.03 2027-03-03 planned',
    ]);
    expect(await untouched()).toEqual(before);
  });

  it('tops up the trains of every workspace, each in its own', async () => {
    const one = await liveProject('ONE');
    const first = await create(one);
    const two = await liveProject('TWO');
    const second = await create(two);
    for (const train of [first, second]) await goOut(train.id, 2);

    expect(await sweep()).toMatchObject({ trainsToppedUp: 2 });
    for (const [p, train] of [
      [one, first],
      [two, second],
    ] as const) {
      const stored = await rows(train.id);
      expect(stored).toHaveLength(5);
      expect(new Set(stored.map((r) => r.workspaceId))).toEqual(new Set([p.workspaceId]));
    }
  });
});

it('a workspace reads its own trains and none of another’s', async () => {
  const other = await liveProject('OTHER');
  const theirs = await create(other);
  const p = await liveProject();
  const ours = await create(p);

  expect((await list(p)).body.trains.map((t: ReleaseTrainDto) => t.id)).toEqual([ours.id]);
  expect((await edit(p, theirs.id, { name: 'Mine now' })).status).toBe(404);
  const read = await withWorkspaceContext(p.ctx, (tx) =>
    releaseTrainRepository.listByProject(other.projectId, other.workspaceId, tx),
  );
  expect(read).toEqual([]);
});
