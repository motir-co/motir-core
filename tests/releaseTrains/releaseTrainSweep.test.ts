// MOTIR-13854 — `system.release-trains-recalculate`, through its registered handler and the
// real service, against real Postgres.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import type { CreateReleaseTrainInput } from '@/lib/dto/releaseTrains';
import { releaseTrainsRecalculate } from '@/lib/jobs/definitions/releaseTrainsRecalculate';
import { jobDefinitions } from '@/lib/jobs/registry';
import { RETRY_POLICIES } from '@/lib/jobs/retries';
import { jobServices } from '@/lib/jobs/services';
import { ReleaseTrainScheduleUnboundedError } from '@/lib/releaseTrains/errors';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { releaseTrainRepository } from '@/lib/repositories/releaseTrainRepository';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { releaseTrainService } from '@/lib/services/releaseTrainService';
import {
  releaseTrainSweepService,
  type ReleaseTrainSweepSummary,
} from '@/lib/services/releaseTrainSweepService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import { JobTestEngine } from '../helpers/jobs';

beforeEach(async () => {
  await truncateAuthTables(adminDb);
  await truncateJobRuns();
  vi.spyOn(console, 'error').mockImplementation(() => {});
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

/** A live project of its own workspace, with two repositories. */
async function liveProject(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const add = async (name: string) =>
    (await projectRepoSetService.addRow(fx.projectId, { role: 'web', name }, fx.ctx)).id;
  const repos = { web: await add('web'), mobile: await add('mobile') };
  await setPhase(fx.projectId, 'live');
  return { ...fx, ...repos, at: { key: fx.projectIdentifier, ctx: fx.ctx } };
}
type Live = Awaited<ReturnType<typeof liveProject>>;

const create = (p: Live, over: Partial<CreateReleaseTrainInput> = {}) =>
  releaseTrainService.createTrain({
    ...p.at,
    input: {
      name: 'Web',
      repositoryIds: [p.web],
      cadence: 'monthly',
      nextReleaseDate: '2026-11-03',
      timezone: 'Europe/Amsterdam',
      ...over,
    },
  });
const second = (p: Live) => create(p, { name: 'Mobile', repositoryIds: [p.mobile] });

/** The first release goes out with no top-up after it: what the pass is there for. */
const loseTopUp = async (trainId: string) => {
  const first = await adminDb.release.findFirstOrThrow({
    where: { trainId },
    orderBy: { releaseDate: 'asc' },
  });
  await adminDb.release.update({ where: { id: first.id }, data: { stage: 'released' } });
};
const rows = (trainId?: string) =>
  adminDb.release.findMany({
    where: trainId ? { trainId } : {},
    orderBy: [{ trainId: 'asc' }, { releaseDate: 'asc' }],
  });
const calendar = async (trainId: string) =>
  (await rows(trainId)).map((r) => [r.version, r.releaseDate.toISOString().slice(0, 10), r.stage]);
const run = async () => {
  const { result } = await new JobTestEngine({ function: releaseTrainsRecalculate }).execute();
  return result as ReleaseTrainSweepSummary;
};
const outcomeOf = (summary: ReleaseTrainSweepSummary, p: Live) =>
  summary.outcomes.find((o) => o.projectId === p.projectId);

describe('the schedule', () => {
  it('is registered hourly at :20, latest and idempotent, with no event trigger', () => {
    expect(jobDefinitions).toContain(releaseTrainsRecalculate);
    expect(releaseTrainsRecalculate).toMatchObject({
      id: 'system.release-trains-recalculate',
      cron: '20 * * * *',
      catchUp: 'latest',
      maxAttempts: RETRY_POLICIES.idempotent.maxAttempts,
    });
    expect(jobServices.releaseTrainSweep).toBe(releaseTrainSweepService);
  });

  it('records one untenanted run, and answers an empty database with zeroes', async () => {
    expect(await run()).toEqual({
      projectsScanned: 0,
      trainsToppedUp: 0,
      trainsSkipped: 0,
      trainsFailed: 0,
      outcomes: [],
    });
    const [ledger] = await adminDb.jobRun.findMany();
    expect(ledger).toMatchObject({
      functionId: 'system.release-trains-recalculate',
      eventName: 'scheduled.system.release-trains-recalculate',
      status: 'succeeded',
      workspaceId: null,
    });
  });
});

describe('a pass', () => {
  it('brings a short train back to three, and a second pass changes nothing', async () => {
    const p = await liveProject();
    const train = await create(p);
    await loseTopUp(train.id);
    const before = await rows();

    expect(await run()).toEqual({
      projectsScanned: 1,
      trainsToppedUp: 1,
      trainsSkipped: 0,
      trainsFailed: 0,
      outcomes: [
        {
          projectId: p.projectId,
          status: 'recalculated',
          trainsToppedUp: 1,
          trainsSkipped: 0,
          trainsFailed: 0,
          error: null,
        },
      ],
    });
    expect(await calendar(train.id)).toEqual([
      ['2026.11', '2026-11-03', 'released'],
      ['2026.12', '2026-12-03', 'planned'],
      ['2027.01', '2027-01-03', 'planned'],
      ['2027.02', '2027-02-03', 'planned'],
    ]);
    const after = await rows();
    expect(after.slice(0, 3)).toEqual(before);

    await run();
    expect(await rows()).toEqual(after);
  });

  it('skips a paused train, an archived one and a project that is not live', async () => {
    const p = await liveProject();
    const paused = await create(p);
    const archived = await second(p);
    await loseTopUp(paused.id);
    await releaseTrainService.pauseTrain({ ...p.at, trainId: paused.id });
    await adminDb.release.updateMany({
      where: { trainId: archived.id },
      data: { stage: 'released' },
    });
    await releaseTrainService.archiveTrain({ ...p.at, trainId: archived.id });
    const building = await liveProject('BUILD');
    await loseTopUp((await create(building)).id);
    await setPhase(building.projectId, 'developing');
    const before = await rows();
    const topUp = vi.spyOn(releaseTrainService, 'topUpTrainSchedule');
    const readTrains = vi.spyOn(releaseTrainRepository, 'listByProject');

    const summary = await run();
    expect(summary).toMatchObject({ projectsScanned: 2, trainsToppedUp: 0, trainsSkipped: 2 });
    expect(outcomeOf(summary, p)).toMatchObject({ status: 'skipped', trainsSkipped: 2 });
    expect(outcomeOf(summary, building)).toMatchObject({ status: 'skipped', trainsSkipped: 0 });
    expect(topUp).not.toHaveBeenCalled();
    expect(readTrains.mock.calls.map(([projectId]) => projectId)).toEqual([p.projectId]);
    expect(await rows()).toEqual(before);
  });

  it('counts a train that changed after it was read as skipped', async () => {
    const p = await liveProject();
    const train = await create(p);
    await second(p);
    vi.spyOn(releaseTrainService, 'topUpTrainSchedule')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...train, paused: true });
    expect(outcomeOf(await run(), p)).toMatchObject({ status: 'skipped', trainsSkipped: 2 });
  });

  it('reaches every project of every workspace, a page at a time', async () => {
    const projects = [await liveProject('ONE'), await liveProject('TWO'), await liveProject('TRE')];
    const trains = [];
    for (const p of projects) trains.push(await create(p));
    for (const train of trains) await loseTopUp(train.id);

    const summary = await releaseTrainSweepService.recalculateAll({ pageSize: 1 });
    expect(summary).toMatchObject({ projectsScanned: 3, trainsToppedUp: 3 });
    for (const train of trains) expect(await calendar(train.id)).toHaveLength(4);
  });

  it('leaves one release per date when two passes overlap', async () => {
    const p = await liveProject();
    const train = await create(p);
    await loseTopUp(train.id);
    const summaries = await Promise.all([
      releaseTrainSweepService.recalculateAll(),
      releaseTrainSweepService.recalculateAll(),
    ]);
    expect(summaries.map((s) => s.trainsFailed)).toEqual([0, 0]);
    expect((await calendar(train.id)).map(([version]) => version)).toEqual([
      '2026.11',
      '2026.12',
      '2027.01',
      '2027.02',
    ]);
  });
});

describe('a failure', () => {
  it('of one train is counted, and every other train is still topped up', async () => {
    const p = await liveProject();
    const other = await liveProject('OTHER');
    const broken = await create(p);
    const healthy = [await second(p), await create(other)];
    for (const train of [broken, ...healthy]) await loseTopUp(train.id);
    const real = releaseTrainService.topUpTrainSchedule;
    vi.spyOn(releaseTrainService, 'topUpTrainSchedule').mockImplementation(async (input) => {
      if (input.trainId === broken.id) throw new ReleaseTrainScheduleUnboundedError('2000-01-01');
      return real(input);
    });

    const summary = await run();
    expect(summary).toMatchObject({ trainsToppedUp: 2, trainsFailed: 1 });
    expect(outcomeOf(summary, p)).toEqual({
      projectId: p.projectId,
      status: 'failed',
      trainsToppedUp: 1,
      trainsSkipped: 0,
      trainsFailed: 1,
      error: 'No three upcoming releases can be reached from 2000-01-01.',
    });
    expect(outcomeOf(summary, other)).toMatchObject({ status: 'recalculated', error: null });
    expect(await calendar(broken.id)).toHaveLength(3);
    for (const train of healthy) expect(await calendar(train.id)).toHaveLength(4);

    // The next run finds it from its stored date, with no person's action.
    vi.restoreAllMocks();
    await run();
    expect(await calendar(broken.id)).toHaveLength(4);
  });

  it('of a project read is on its outcome, and the next project is still visited', async () => {
    const p = await liveProject();
    const other = await liveProject('OTHER');
    const train = await create(other);
    await loseTopUp(train.id);
    const real = projectRepository.findById;
    vi.spyOn(projectRepository, 'findById').mockImplementation(async (id, tx) => {
      if (id === p.projectId) throw 'connection lost';
      return real(id, tx);
    });
    const summary = await run();
    expect(outcomeOf(summary, p)).toMatchObject({ status: 'failed', error: 'connection lost' });
    expect(outcomeOf(summary, other)).toMatchObject({ status: 'recalculated' });
    expect(await calendar(train.id)).toHaveLength(4);
  });
});
