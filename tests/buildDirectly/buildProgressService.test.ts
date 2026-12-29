// MOTIR-13275 — the read side of a direct build, against real Postgres. The fixture holds
// a second project WITH ITS OWN BUILD in the same workspace, so a read that forgot the
// project would return the wrong row rather than none.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { GENERATION_STAGE_TEXT, GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { BUILD_STALLED_AFTER_MS, buildProgressService } from '@/lib/services/buildProgressService';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  countRows,
  seedBuild,
  seedEvents,
  seedJob,
  seedRepository,
  seedRunCredit,
  type BuildOwner,
} from './buildProgressFixtures';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

let mine: BuildOwner;
let sibling: BuildOwner;
let foreign: BuildOwner;

beforeEach(async () => {
  await truncateAuthTables();
  mine = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  const other = await createTestProject({
    workspaceId: mine.workspaceId,
    actorUserId: mine.ownerId,
    identifier: 'SIB',
  });
  sibling = { ...mine, projectId: other.id };
  foreign = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
});
afterEach(() => vi.useRealTimers());
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const scopeOf = (o: BuildOwner) => ({ workspaceId: o.workspaceId });
const atNow = () => vi.useFakeTimers({ toFake: ['Date'], now: NOW });

describe('readProjectBuild', () => {
  it("returns the project's own record, not its sibling's", async () => {
    const jobId = await seedJob(mine);
    const id = await seedBuild(mine, { generationJobId: jobId });
    await seedBuild(sibling, { outcome: 'failed', failureCode: 'x', failureMessage: 'y' });

    expect(await buildProgressService.readProjectBuild(mine.projectId, scopeOf(mine))).toEqual(
      expect.objectContaining({
        id,
        outcome: 'launched',
        failureCode: null,
        failureMessage: null,
        generationJobId: jobId,
      }),
    );
  });

  it('returns null for a project with no record', async () => {
    await seedBuild(sibling);
    expect(await buildProgressService.readProjectBuild(mine.projectId, scopeOf(mine))).toBeNull();
  });

  it('returns the newest by creation time, then by id', async () => {
    await seedBuild(mine, { id: 'z-old', createdAt: ago(5000) });
    await seedBuild(mine, { id: 'a-new', createdAt: ago(1000) });
    await seedBuild(mine, { id: 'b-new', createdAt: ago(1000) });
    const build = await buildProgressService.readProjectBuild(mine.projectId, scopeOf(mine));
    expect(build?.id).toBe('b-new');
  });
});

describe('readOwnedBuild', () => {
  it('returns the record its project owns', async () => {
    const id = await seedBuild(mine);
    const build = await buildProgressService.readOwnedBuild(id, mine.projectId, scopeOf(mine));
    expect(build).toEqual(expect.objectContaining({ id, projectId: mine.projectId }));
  });

  it("returns null for a sibling project's, another workspace's and a missing record", async () => {
    const ids = [await seedBuild(sibling), await seedBuild(foreign), 'no-such-build'];
    for (const id of ids) {
      expect(
        await buildProgressService.readOwnedBuild(id, mine.projectId, scopeOf(mine)),
      ).toBeNull();
    }
  });
});

describe('readJobProgress', () => {
  it('returns the stored reading, the same on every read', async () => {
    atNow();
    const jobId = await seedJob(mine, {
      status: 'running',
      createdAt: ago(9000),
      startedAt: ago(8000),
    });
    const buildRecordId = await seedBuild(mine, { generationJobId: jobId });
    await seedEvents(mine, jobId, [
      { stage: 'reading_idea', createdAt: ago(7000) },
      { stage: 'designing_domain', createdAt: ago(6000) },
    ]);
    await seedEvents(sibling, await seedJob(sibling), [{ stage: 'finishing' }]);

    const read = () => buildProgressService.readJobProgress(jobId, mine.projectId, scopeOf(mine));
    const first = await read();
    expect(first).toEqual({
      jobId,
      status: 'running',
      reason: null,
      startedAt: ago(8000).toISOString(),
      endedAt: null,
      events: [
        {
          sequenceNumber: 1,
          stage: 'reading_idea',
          text: GENERATION_STAGE_TEXT.reading_idea,
          createdAt: ago(7000).toISOString(),
        },
        {
          sequenceNumber: 2,
          stage: 'designing_domain',
          text: GENERATION_STAGE_TEXT.designing_domain,
          createdAt: ago(6000).toISOString(),
        },
      ],
      currentStage: 'designing_domain',
      state: 'running',
      creditsSpent: null,
      stoppedByName: null,
      buildRecordId,
    });
    expect(await read()).toEqual(first);
  });

  it('reads a job no build record names, before its first event', async () => {
    atNow();
    const jobId = await seedJob(mine, { createdAt: ago(1000) });
    expect(
      await buildProgressService.readJobProgress(jobId, mine.projectId, scopeOf(mine)),
    ).toEqual(
      expect.objectContaining({
        state: 'queued',
        startedAt: ago(1000).toISOString(),
        events: [],
        currentStage: null,
        buildRecordId: null,
      }),
    );
  });

  it('returns every event past one page of the stage-event read', async () => {
    const jobId = await seedJob(mine, { status: 'running' });
    await seedEvents(
      mine,
      jobId,
      Array.from({ length: 205 }, (_, i) => ({ stage: GENERATION_STAGES[i % 5]! })),
    );
    const progress = await buildProgressService.readJobProgress(
      jobId,
      mine.projectId,
      scopeOf(mine),
    );
    expect(progress?.events.map((e) => e.sequenceNumber)).toEqual(
      Array.from({ length: 205 }, (_, i) => i + 1),
    );
  });

  it("answers null for a sibling project's job, another workspace's and no job", async () => {
    const ids = [await seedJob(sibling), await seedJob(foreign), 'no-such-job'];
    for (const id of ids) {
      expect(
        await buildProgressService.readJobProgress(id, mine.projectId, scopeOf(mine)),
      ).toBeNull();
    }
  });

  it.each(['succeeded', 'failed', 'stopped_for_no_credit', 'stopped', 'paused'] as const)(
    'reads a %s job as itself however old it is',
    async (status) => {
      atNow();
      const long = BUILD_STALLED_AFTER_MS * 10;
      const jobId = await seedJob(mine, {
        status,
        reason: 'why',
        createdAt: ago(long),
        startedAt: ago(long),
        endedAt: ago(long - 1),
      });
      expect(
        await buildProgressService.readJobProgress(jobId, mine.projectId, scopeOf(mine)),
      ).toEqual(
        expect.objectContaining({
          status,
          state: status,
          reason: 'why',
          endedAt: ago(long - 1).toISOString(),
        }),
      );
    },
  );

  it.each([
    ['failed', ['reading_idea', 'writing_schema'], 'writing_schema'],
    ['stopped_for_no_credit', ['reading_idea', 'writing_schema'], 'writing_schema'],
    ['stopped', ['reading_idea', 'writing_schema'], 'writing_schema'],
    ['succeeded', ['reading_idea', 'writing_schema', 'finishing'], 'finishing'],
  ] as const)(
    "reads a %s job's stages without the one its settle appends unless it finished",
    async (status, stages, currentStage) => {
      const jobId = await seedJob(mine, { status, endedAt: new Date() });
      await seedEvents(mine, jobId, [
        { stage: 'reading_idea' },
        { stage: 'writing_schema' },
        { stage: 'finishing' },
      ]);
      const progress = await buildProgressService.readJobProgress(
        jobId,
        mine.projectId,
        scopeOf(mine),
      );
      expect(progress?.events.map((e) => e.stage)).toEqual(stages);
      expect(progress?.currentStage).toBe(currentStage);
    },
  );

  it("carries the run's own credits figure: none without a record, zero before any spend", async () => {
    const jobId = await seedJob(mine, { status: 'running', startedAt: new Date() });
    const read = () => buildProgressService.readJobProgress(jobId, mine.projectId, scopeOf(mine));
    expect((await read())!.creditsSpent).toBeNull();
    await seedRunCredit(mine, jobId, 0);
    expect((await read())!.creditsSpent).toBe(0);
    await adminDb.directRunCredit.updateMany({ data: { creditsSpent: 240 } });
    expect((await read())!.creditsSpent).toBe(240);
    expect(await adminDb.directRunCredit.findFirst()).toMatchObject({ creditsSpent: 240 });
  });

  it('names who stopped a stopped job by their current name, and nobody in any other state', async () => {
    const stop = { stopRequestedByUserId: mine.ownerId, stopRequestedAt: new Date() };
    const nameOf = async (jobId: string) =>
      (await buildProgressService.readJobProgress(jobId, mine.projectId, scopeOf(mine)))!
        .stoppedByName;
    const stopped = await seedJob(mine, { status: 'stopped', endedAt: new Date(), ...stop });
    await adminDb.user.update({ where: { id: mine.ownerId }, data: { name: 'Dana Renamed' } });
    expect(await nameOf(stopped)).toBe('Dana Renamed');
    for (const status of [
      'queued',
      'running',
      'paused',
      'succeeded',
      'failed',
      'stopped_for_no_credit',
    ] as const) {
      expect(await nameOf(await seedJob(mine, { status, ...stop }))).toBeNull();
    }
    expect(await nameOf(await seedJob(mine, { status: 'stopped' }))).toBeNull();
  });

  // Where the last sign of life comes from: the creation, the start, or the newest event.
  const signs = {
    'a queued job by its creation': (at: Date) => seedJob(mine, { createdAt: at }),
    'a running job by its start': (at: Date) =>
      seedJob(mine, { status: 'running', createdAt: ago(9e6), startedAt: at }),
    'a running job by its newest event': async (at: Date) => {
      const jobId = await seedJob(mine, {
        status: 'running',
        createdAt: ago(9e6),
        startedAt: ago(9e6),
      });
      await seedEvents(mine, jobId, [
        { stage: 'reading_idea', createdAt: ago(8e6) },
        { stage: 'writing_schema', createdAt: at },
      ]);
      return jobId;
    },
  };
  it.each(Object.entries(signs))('stalls %s only once the wait has passed', async (_name, seed) => {
    atNow();
    const stateAt = async (age: number) => {
      const progress = await buildProgressService.readJobProgress(
        await seed(ago(age)),
        mine.projectId,
        scopeOf(mine),
      );
      return { stalled: progress?.state === 'stalled', own: progress?.state === progress?.status };
    };
    expect(BUILD_STALLED_AFTER_MS).toBe(180_000);
    expect(await stateAt(BUILD_STALLED_AFTER_MS - 1)).toEqual({ stalled: false, own: true });
    expect(await stateAt(BUILD_STALLED_AFTER_MS)).toEqual({ stalled: false, own: true });
    expect(await stateAt(BUILD_STALLED_AFTER_MS + 1)).toEqual({ stalled: true, own: false });
  });
});

it('no read writes a row', async () => {
  const repositoryId = await seedRepository(mine);
  const jobId = await seedJob(mine, { repositoryId });
  const buildId = await seedBuild(mine, { generationJobId: jobId, repositoryId });
  await seedEvents(mine, jobId, [{ stage: 'reading_idea' }]);
  const before = await countRows();
  await buildProgressService.readProjectBuild(mine.projectId, scopeOf(mine));
  await buildProgressService.readOwnedBuild(buildId, mine.projectId, scopeOf(mine));
  await buildProgressService.readJobProgress(jobId, mine.projectId, scopeOf(mine));
  expect(await countRows()).toEqual(before);
});
