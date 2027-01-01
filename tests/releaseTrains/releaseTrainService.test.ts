// MOTIR-13852 — `releaseTrainService` and the train-presence seam against real Postgres.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import type { CreateReleaseTrainInput, ReleaseTrainDto } from '@/lib/dto/releaseTrains';
import { ProjectNotFoundError, ProjectPhaseLockedError } from '@/lib/projects/errors';
import { projectHasReleaseTrain } from '@/lib/releaseTrains/releaseTrainPresence';
import { releaseRepository } from '@/lib/repositories/releaseRepository';
import { releaseTrainRepository } from '@/lib/repositories/releaseTrainRepository';
import { projectPhaseService } from '@/lib/services/projectPhaseService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { releaseTrainService } from '@/lib/services/releaseTrainService';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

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

async function liveProject(identifier = 'ACME') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const add = async (name: string) =>
    (await projectRepoSetService.addRow(fx.projectId, { role: 'web', name }, fx.ctx)).id;
  const repos = { web: await add('web'), mobile: await add('mobile'), api: await add('api') };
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
const named = { versionScheme: 'semantic', version: '2.4.0' } as const;
const calendar = (train: ReleaseTrainDto) => train.releases.map((r) => [r.version, r.releaseDate]);
const rows = (trainId: string) =>
  adminDb.release.findMany({ where: { trainId }, orderBy: { releaseDate: 'asc' } });
/** What the release switch-on will do: nothing in this service marks a release gone out. */
const goOut = (...ids: string[]) =>
  adminDb.release.updateMany({ where: { id: { in: ids } }, data: { stage: 'released' } });
const topUp = (p: Live, trainId: string) =>
  releaseTrainService.topUpTrainSchedule({ workspaceId: p.workspaceId, trainId });
const counts = async () => [
  await adminDb.releaseTrain.count(),
  await adminDb.release.count(),
  await adminDb.releaseTrainRepository.count(),
];
const has = (p: Live, projectId = p.projectId) =>
  withWorkspaceContext(p.ctx, (tx) => projectHasReleaseTrain(projectId, tx));

describe('creating and listing', () => {
  it('stores each train with its next three releases, and lists the soonest first', async () => {
    const p = await liveProject();
    const web = await create(p, { nextReleaseDate: '2026-12-01', repositoryIds: [p.web, p.api] });
    const mobile = await create(p, {
      name: 'Mobile',
      repositoryIds: [p.mobile],
      cadence: 'quarterly',
    });

    expect(web).toMatchObject({
      name: 'Web',
      cadence: 'monthly',
      cadenceWeeks: null,
      nextReleaseDate: '2026-12-01',
      timezone: 'Europe/Amsterdam',
      versionScheme: 'calendar',
      version: null,
      paused: false,
      archived: false,
    });
    expect(web.repositories).toEqual(
      expect.arrayContaining([
        { id: p.web, name: 'web' },
        { id: p.api, name: 'api' },
      ]),
    );
    expect(calendar(mobile)).toEqual([
      ['2026.11', '2026-11-03'],
      ['2027.02', '2027-02-03'],
      ['2027.05', '2027-05-03'],
    ]);
    expect(mobile.releases.every((r) => r.stage === 'planned')).toBe(true);
    expect(await releaseTrainService.listTrains(p.at)).toEqual([mobile, web]);
    // The key is read whatever its case.
    expect(await releaseTrainService.listTrains({ ...p.at, key: 'acme' })).toHaveLength(2);
  });

  it('carries the one version of a semantic or free-name train on every release', async () => {
    const p = await liveProject();
    const train = await create(p, { ...named, cadence: 'every_n_weeks', cadenceWeeks: 2 });
    expect(train).toMatchObject({ version: '2.4.0', cadenceWeeks: 2 });
    expect(calendar(train)).toEqual([
      ['2.4.0', '2026-11-03'],
      ['2.4.0', '2026-11-17'],
      ['2.4.0', '2026-12-01'],
    ]);
  });

  it('stores nothing when it refuses', async () => {
    const p = await liveProject();
    const other = await liveProject('OTHER');
    const refused = (over: Partial<CreateReleaseTrainInput>, error: object) =>
      expect(create(p, over)).rejects.toMatchObject(error);

    await refused({ repositoryIds: [] }, { code: 'RELEASE_TRAIN_REPOSITORY_REQUIRED' });
    await refused(
      { repositoryIds: [p.web, other.web] },
      { code: 'RELEASE_TRAIN_UNKNOWN_REPOSITORY', repositoryId: other.web },
    );
    await refused(
      { cadence: 'every_n_weeks', cadenceWeeks: 4, nextReleaseDate: '2027-01-10' },
      {
        code: 'RELEASE_TRAIN_CALENDAR_VERSION_COLLISION',
        version: '2027.05',
        firstDate: '2027-05-02',
        secondDate: '2027-05-30',
      },
    );
    await refused({ timezone: 'Nowhere' }, { code: 'RELEASE_TRAIN_INVALID_TIMEZONE' });
    await refused({ name: '' }, { code: 'RELEASE_TRAIN_INVALID_NAME' });
    expect(await counts()).toEqual([0, 0, 0]);
  });

  it('answers a project that is not there, or not live, with its own refusal', async () => {
    const p = await liveProject();
    const train = await create(p);
    await expect(releaseTrainService.listTrains({ ...p.at, key: 'NOPE' })).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );

    await setPhase(p.projectId, 'developing');
    const before = await counts();
    const one = { ...p.at, trainId: train.id };
    for (const call of [
      () => releaseTrainService.listTrains(p.at),
      () => create(p, { repositoryIds: [p.api] }),
      () => releaseTrainService.updateTrain({ ...one, input: { name: 'New' } }),
      () => releaseTrainService.pauseTrain(one),
      () => releaseTrainService.resumeTrain(one),
      () => releaseTrainService.archiveTrain(one),
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: 'PROJECT_NOT_LIVE',
        name: 'ProjectNotLiveError',
      });
    }
    expect(await topUp(p, train.id)).toBeNull();
    expect(await counts()).toEqual(before);
  });
});

describe('one repository, one active train', () => {
  it('names the train that holds it, a paused one included, until that train is archived', async () => {
    const p = await liveProject();
    const web = await create(p, { repositoryIds: [p.web, p.api] });
    await releaseTrainService.pauseTrain({ ...p.at, trainId: web.id });
    const second = () => create(p, { name: 'API', repositoryIds: [p.mobile, p.api] });
    await expect(second()).rejects.toMatchObject({
      code: 'RELEASE_TRAIN_REPOSITORY_TAKEN',
      repository: { id: p.api, name: 'api' },
      train: { id: web.id, name: 'Web' },
    });

    await goOut(...web.releases.map((r) => r.id));
    await releaseTrainService.archiveTrain({ ...p.at, trainId: web.id });
    expect((await second()).name).toBe('API');
  });

  it('lets one of two creates that race for it through', async () => {
    const p = await liveProject();
    const results = await Promise.allSettled([
      create(p, { name: 'One' }),
      create(p, { name: 'Two' }),
    ]);
    const [won] = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const [lost] = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    expect(lost).toMatchObject({
      code: 'RELEASE_TRAIN_REPOSITORY_TAKEN',
      train: { id: won!.id, name: won!.name },
    });
    expect(await counts()).toEqual([1, 3, 1]);
  });

  it('names it too when only the unique key saw it, and writes once it is free again', async () => {
    const p = await liveProject();
    const web = await create(p);
    // The read that would have caught it answers as it did a moment too early.
    const look = vi.spyOn(releaseTrainRepository, 'findHoldingTrainForRepository');
    look.mockResolvedValueOnce(null);
    await expect(create(p, { name: 'Late' })).rejects.toMatchObject({
      code: 'RELEASE_TRAIN_REPOSITORY_TAKEN',
      repository: { id: p.web, name: 'web' },
      train: { id: web.id, name: 'Web' },
    });

    look.mockResolvedValueOnce(null);
    const claim = vi.spyOn(releaseTrainRepository, 'addRepositories');
    const shipped = claim.getMockImplementation() ?? releaseTrainRepository.addRepositories;
    claim.mockImplementationOnce(async (...args) => {
      try {
        await shipped.call(releaseTrainRepository, ...args);
      } finally {
        await adminDb.releaseTrain.delete({ where: { id: web.id } });
      }
    });
    expect((await create(p, { name: 'Late' })).name).toBe('Late');
  });
});

describe('editing', () => {
  it('re-schedules only what has not gone out', async () => {
    const p = await liveProject();
    const train = await create(p);
    await goOut(train.releases[0]!.id);
    const edited = await releaseTrainService.updateTrain({
      ...p.at,
      trainId: train.id,
      input: { cadence: 'quarterly', nextReleaseDate: '2026-12-10' },
    });
    expect(calendar(edited)).toEqual([
      ['2026.12', '2026-12-10'],
      ['2027.03', '2027-03-10'],
      ['2027.06', '2027-06-10'],
    ]);
    const stored = await rows(train.id);
    expect(stored).toHaveLength(4);
    expect(stored[0]).toMatchObject({
      id: train.releases[0]!.id,
      version: '2026.11',
      stage: 'released',
    });
  });

  it('touches no release when neither the schedule nor the version changed', async () => {
    const p = await liveProject();
    const train = await create(p);
    const edited = await releaseTrainService.updateTrain({
      ...p.at,
      trainId: train.id,
      input: { name: 'Site', timezone: 'UTC', repositoryIds: [p.web, p.api] },
    });
    expect(edited).toMatchObject({ name: 'Site', timezone: 'UTC', releases: train.releases });
    expect(edited.repositories.map((r) => r.name).sort()).toEqual(['api', 'web']);
  });

  it('renames what has not gone out when the version changes', async () => {
    const p = await liveProject();
    const train = await create(p, named);
    await goOut(train.releases[0]!.id);
    const edit = (input: object) =>
      releaseTrainService.updateTrain({ ...p.at, trainId: train.id, input });
    const bumped = await edit({ version: '2.5.0' });
    expect(bumped.releases).toEqual(
      train.releases.slice(1).map((r) => ({ ...r, version: '2.5.0' })),
    );
    expect((await rows(train.id))[0]!.version).toBe('2.4.0');
    expect(calendar(await edit({ versionScheme: 'calendar' }))).toEqual([
      ['2026.12', '2026-12-03'],
      ['2027.01', '2027-01-03'],
    ]);
  });

  it('refuses a calendar version one of its releases went out under', async () => {
    const p = await liveProject();
    const train = await create(p);
    await goOut(train.releases[0]!.id);
    await expect(
      releaseTrainService.updateTrain({
        ...p.at,
        trainId: train.id,
        input: { nextReleaseDate: '2026-11-20' },
      }),
    ).rejects.toMatchObject({
      version: '2026.11',
      firstDate: '2026-11-03',
      secondDate: '2026-11-20',
    });
    expect((await releaseTrainService.listTrains(p.at))[0]!.nextReleaseDate).toBe('2026-11-03');
  });

  it('gives a paused train no more releases than it had', async () => {
    const p = await liveProject();
    const train = await create(p);
    const one = { ...p.at, trainId: train.id };
    await releaseTrainService.pauseTrain(one);
    await goOut(train.releases[0]!.id);
    const edited = await releaseTrainService.updateTrain({
      ...one,
      input: { nextReleaseDate: '2026-12-10' },
    });
    expect(edited.releases.map((r) => r.releaseDate)).toEqual(['2026-12-10', '2027-01-10']);

    await goOut(...edited.releases.map((r) => r.id));
    const empty = await releaseTrainService.updateTrain({
      ...one,
      input: { nextReleaseDate: '2027-03-10' },
    });
    expect(empty.releases).toEqual([]);
  });

  it('refuses a train that is not this project’s', async () => {
    const p = await liveProject();
    const other = await liveProject('OTHER');
    const theirs = await create(other);
    for (const trainId of [theirs.id, 'nope']) {
      await expect(
        releaseTrainService.updateTrain({ ...p.at, trainId, input: {} }),
      ).rejects.toMatchObject({ code: 'RELEASE_TRAIN_NOT_FOUND', trainId });
    }
  });

  it('names the date when a release was put on it behind the edit’s back', async () => {
    const p = await liveProject();
    const train = await create(p, named);
    const moved = { ...p.at, trainId: train.id, input: { nextReleaseDate: '2026-11-05' } };
    const clear = vi.spyOn(releaseRepository, 'deleteByIds');
    clear.mockResolvedValueOnce(undefined);
    await adminDb.release.create({
      data: {
        trainId: train.id,
        workspaceId: p.workspaceId,
        version: 'x',
        releaseDate: new Date('2026-12-05T00:00:00Z'),
      },
    });
    await expect(releaseTrainService.updateTrain(moved)).rejects.toMatchObject({
      code: 'RELEASE_TRAIN_DUPLICATE_RELEASE_DATE',
      trainId: train.id,
      releaseDate: '2026-12-05',
    });
  });

  it('lets an error that is no lost key through as it is', async () => {
    const p = await liveProject();
    vi.spyOn(releaseRepository, 'createMany').mockRejectedValueOnce(new Error('boom'));
    await expect(create(p)).rejects.toThrow('boom');
  });
});

describe('pausing, resuming and archiving', () => {
  it('keeps what a paused train scheduled, adds nothing, and fills it up on resume', async () => {
    const p = await liveProject();
    const train = await create(p);
    const one = { ...p.at, trainId: train.id };
    const paused = await releaseTrainService.pauseTrain(one);
    expect(paused).toEqual({ ...train, paused: true });
    expect(await releaseTrainService.pauseTrain(one)).toEqual(paused);

    await goOut(train.releases[0]!.id);
    expect((await topUp(p, train.id))!.releases).toEqual(train.releases.slice(1));
    const resumed = await releaseTrainService.resumeTrain(one);
    expect(resumed.paused).toBe(false);
    expect(resumed.releases.slice(0, 2)).toEqual(train.releases.slice(1));
    expect(resumed.releases[2]).toMatchObject({ version: '2027.02', releaseDate: '2027-02-03' });
  });

  it('archives only once every release has gone out, and keeps them', async () => {
    const p = await liveProject();
    const train = await create(p);
    const one = { ...p.at, trainId: train.id };
    await goOut(train.releases[0]!.id);
    await expect(releaseTrainService.archiveTrain(one)).rejects.toMatchObject({
      code: 'RELEASE_TRAIN_ARCHIVE_BLOCKED',
      upcomingCount: 2,
    });
    expect(await counts()).toEqual([1, 3, 1]);

    await goOut(...train.releases.map((r) => r.id));
    expect(await releaseTrainService.archiveTrain(one)).toMatchObject({
      archived: true,
      repositories: [],
      releases: [],
    });
    expect(await counts()).toEqual([1, 3, 0]);
    expect(await releaseTrainService.listTrains(p.at)).toEqual([]);
    await expect(releaseTrainService.archiveTrain(one)).rejects.toMatchObject({
      code: 'RELEASE_TRAIN_NOT_FOUND',
    });
    expect(await topUp(p, train.id)).toBeNull();
    expect(await topUp(p, 'nope')).toBeNull();
  });
});

describe('topping up', () => {
  it('fills the calendar past what went out and leaves every stored release alone', async () => {
    const p = await liveProject();
    const train = await create(p);
    await goOut(train.releases[0]!.id);
    const before = await rows(train.id);
    const topped = (await topUp(p, train.id))!;
    expect(calendar(topped)).toEqual([
      ['2026.12', '2026-12-03'],
      ['2027.01', '2027-01-03'],
      ['2027.02', '2027-02-03'],
    ]);
    expect((await rows(train.id)).slice(0, 3)).toEqual(before);
    expect(await topUp(p, train.id)).toEqual(topped);
  });

  it('leaves one release per date when two run at once', async () => {
    const p = await liveProject();
    const train = await create(p);
    await goOut(...train.releases.map((r) => r.id));
    const [a, b] = await Promise.all([topUp(p, train.id), topUp(p, train.id)]);
    expect(a).toEqual(b);
    expect(await rows(train.id)).toHaveLength(6);
  });

  it('reads again when the unique key says a date was taken', async () => {
    const p = await liveProject();
    const train = await create(p);
    await goOut(train.releases[0]!.id);
    const add = releaseRepository.createMany;
    vi.spyOn(releaseRepository, 'createMany').mockImplementationOnce(async (data, tx) => {
      await add.call(releaseRepository, data, tx);
      return add.call(releaseRepository, data, tx);
    });
    expect((await topUp(p, train.id))!.releases).toHaveLength(3);
    expect(await rows(train.id)).toHaveLength(4);
  });

  it('refuses a next release date it can never catch up from, and passes other errors on', async () => {
    const p = await liveProject();
    const train = await create(p, { ...named, cadence: 'weekly' });
    await goOut(...train.releases.map((r) => r.id));
    await adminDb.release.update({
      where: { id: train.releases[2]!.id },
      data: { releaseDate: new Date('2100-01-01T00:00:00Z') },
    });
    await expect(topUp(p, train.id)).rejects.toMatchObject({
      code: 'RELEASE_TRAIN_SCHEDULE_UNBOUNDED',
      nextReleaseDate: '2026-11-03',
    });
  });
});

describe('the train-presence seam', () => {
  it('answers yes for any train, archived too, and no for none or an unknown project', async () => {
    const p = await liveProject();
    expect(await has(p)).toBe(false);
    expect(await has(p, 'nope')).toBe(false);
    const train = await create(p);
    expect(await has(p)).toBe(true);
    await goOut(...train.releases.map((r) => r.id));
    await releaseTrainService.archiveTrain({ ...p.at, trainId: train.id });
    expect(await has(p)).toBe(true);
  });

  it('keeps a project that has a train live', async () => {
    const p = await liveProject();
    const revert = () => projectPhaseService.setProjectPhase({ ...p.at, phase: 'developing' });
    expect(await revert()).toBe('developing');
    await setPhase(p.projectId, 'live');
    await create(p);
    await expect(revert()).rejects.toBeInstanceOf(ProjectPhaseLockedError);
  });
});
