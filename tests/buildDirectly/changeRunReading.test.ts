// MOTIR-13583 — the change run reading. First the pure derivation (no database): every
// state over the job phase crossed with the deploy state. Then the read against real
// Postgres: the events, the deploy of the change's own commit, the credits figure, the
// retry flags, the null answers, and that no read writes a row.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectDeployFailureCode, DirectDeployState } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import {
  CHANGE_RUN_DEPLOY_STAGE,
  CHANGE_RUN_STAGES,
  currentStageOf,
  deriveChangeRunState,
  failingStageOf,
  type ChangeJobPhase,
  type ChangeRunSigns,
} from '@/lib/hosting/changeRunState';
import { CHANGE_STAGES } from '@/lib/hosting/changeStageEvents';
import { GENERATION_STAGES, GENERATION_STAGE_TEXT } from '@/lib/hosting/generationStageEvents';
import { BUILD_STALLED_AFTER_MS, buildProgressService } from '@/lib/services/buildProgressService';
import { directChangeService } from '@/lib/services/directChangeService';
import { createTestProject } from '../fixtures/projectFixtures';
import { createTestUser } from '../fixtures/userFixtures';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  countRows,
  seedEvents,
  seedJob,
  seedRepository,
  seedRunCredit,
} from './buildProgressFixtures';
import { TAKEN_DOWN } from './changeStartFixtures';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const WAIT = BUILD_STALLED_AFTER_MS;

describe('the stages of a change run', () => {
  it('are the three change stages, then the deploy', () => {
    expect(CHANGE_RUN_DEPLOY_STAGE).toBe('deploy');
    expect([...CHANGE_RUN_STAGES]).toEqual([...CHANGE_STAGES, 'deploy']);
  });

  it('leave the first build vocabulary as its five stages', () => {
    expect([...GENERATION_STAGES]).toEqual([
      'reading_idea',
      'designing_domain',
      'writing_schema',
      'writing_screens',
      'finishing',
    ]);
    expect(Object.keys(GENERATION_STAGE_TEXT)).toEqual([...GENERATION_STAGES]);
  });
});

describe('deriveChangeRunState', () => {
  const signs = (over: Partial<ChangeRunSigns>): ChangeRunSigns => ({
    jobPhase: 'running',
    jobStartedAtMs: NOW - 1000,
    jobEndedAtMs: null,
    lastStageEventAtMs: null,
    deployState: null,
    deployUpdatedAtMs: null,
    nowMs: NOW,
    stalledAfterMs: WAIT,
    ...over,
  });

  it('reads a queued and a running job as they are while they show movement', () => {
    expect(deriveChangeRunState(signs({ jobPhase: 'queued' }))).toBe('queued');
    expect(deriveChangeRunState(signs({ jobPhase: 'running' }))).toBe('running');
  });

  it('reads stalled past the wait and not one millisecond before it', () => {
    for (const jobPhase of ['queued', 'running'] as const) {
      expect(deriveChangeRunState(signs({ jobPhase, jobStartedAtMs: NOW - WAIT }))).toBe(jobPhase);
      expect(deriveChangeRunState(signs({ jobPhase, jobStartedAtMs: NOW - WAIT - 1 }))).toBe(
        'stalled',
      );
    }
  });

  it('measures from the later of the start and the newest change stage event', () => {
    const old = NOW - WAIT - 60_000;
    expect(
      deriveChangeRunState(signs({ jobStartedAtMs: old, lastStageEventAtMs: NOW - WAIT })),
    ).toBe('running');
    expect(
      deriveChangeRunState(signs({ jobStartedAtMs: old, lastStageEventAtMs: NOW - WAIT - 1 })),
    ).toBe('stalled');
    expect(deriveChangeRunState(signs({ jobStartedAtMs: NOW - 5, lastStageEventAtMs: old }))).toBe(
      'running',
    );
  });

  it('reads a job that ended short or waits on an answer as it is, whatever the clock or a deploy says', () => {
    for (const jobPhase of ['failed', 'stopped_for_no_credit', 'stopped', 'paused'] as const) {
      for (const deployState of [null, 'going_online', 'online', 'failed'] as const) {
        expect(
          deriveChangeRunState(signs({ jobPhase, deployState, jobStartedAtMs: NOW - WAIT * 9 })),
        ).toBe(jobPhase);
      }
    }
  });

  it('reads every deploy state of a succeeded job distinctly', () => {
    const done = { jobPhase: 'succeeded' as const, jobEndedAtMs: NOW - 10 };
    const moved = { deployUpdatedAtMs: NOW - 10 };
    expect(deriveChangeRunState(signs({ ...done, deployState: 'online', ...moved }))).toBe('live');
    expect(deriveChangeRunState(signs({ ...done, deployState: 'failed', ...moved }))).toBe(
      'failed',
    );
    expect(deriveChangeRunState(signs({ ...done, deployState: 'going_online', ...moved }))).toBe(
      'running',
    );
    expect(deriveChangeRunState(signs({ ...done }))).toBe('running');
  });

  it('never reads live or failed for a succeeded job with no deploy record: running, then stalled', () => {
    const done = { jobPhase: 'succeeded' as const, jobStartedAtMs: NOW - WAIT * 9 };
    expect(deriveChangeRunState(signs({ ...done, jobEndedAtMs: NOW - WAIT }))).toBe('running');
    expect(deriveChangeRunState(signs({ ...done, jobEndedAtMs: NOW - WAIT - 1 }))).toBe('stalled');
    // A job row with no end falls back to its start.
    expect(deriveChangeRunState(signs({ ...done }))).toBe('stalled');
  });

  it('measures a deploy that is going online from when its record last moved', () => {
    const done = {
      jobPhase: 'succeeded' as const,
      jobEndedAtMs: NOW - WAIT * 9,
      deployState: 'going_online' as const,
    };
    expect(deriveChangeRunState(signs({ ...done, deployUpdatedAtMs: NOW - WAIT }))).toBe('running');
    expect(deriveChangeRunState(signs({ ...done, deployUpdatedAtMs: NOW - WAIT - 1 }))).toBe(
      'stalled',
    );
  });

  it('stays live however old the deploy is', () => {
    expect(
      deriveChangeRunState(
        signs({
          jobPhase: 'succeeded',
          deployState: 'online',
          deployUpdatedAtMs: NOW - WAIT * 99,
        }),
      ),
    ).toBe('live');
  });
});

describe('currentStageOf and failingStageOf', () => {
  const phases: ChangeJobPhase[] = [
    'queued',
    'running',
    'succeeded',
    'failed',
    'stopped_for_no_credit',
    'stopped',
    'paused',
  ];

  it('names the last change stage, or the deploy once the job succeeded', () => {
    expect(currentStageOf('queued', null)).toBeNull();
    expect(currentStageOf('running', 'change_screens')).toBe('change_screens');
    expect(currentStageOf('failed', 'change_domain_logic')).toBe('change_domain_logic');
    expect(currentStageOf('succeeded', 'change_domain_logic')).toBe('deploy');
    expect(currentStageOf('succeeded', null)).toBe('deploy');
  });

  it('names the stage a failed job reached, the deploy for a failed deploy, and nothing otherwise', () => {
    expect(failingStageOf('failed', 'change_screens', null)).toBe('change_screens');
    expect(failingStageOf('failed', null, null)).toBeNull();
    expect(failingStageOf('succeeded', 'change_domain_logic', 'failed')).toBe('deploy');
    for (const phase of phases.filter((p) => p !== 'failed')) {
      for (const deployState of [null, 'going_online', 'online'] as const) {
        expect(failingStageOf(phase, 'change_screens', deployState)).toBeNull();
      }
    }
    expect(failingStageOf('stopped_for_no_credit', 'change_screens', 'failed')).toBeNull();
  });
});

describe('the change run read', () => {
  let fx: WorkItemFixture;
  let repositoryId: string;
  const scope = () => ({ userId: fx.ownerId, workspaceId: fx.workspaceId });
  const read = (jobId: string) => buildProgressService.readChangeRun(jobId, fx.projectId, scope());

  const changeJob = (
    input: Omit<NonNullable<Parameters<typeof seedJob>[1]>, 'mode' | 'repositoryId'> = {},
  ) =>
    seedJob(fx, {
      status: 'running',
      startedAt: new Date(),
      ...input,
      mode: 'change',
      repositoryId,
    });

  async function seedDeploy(
    commitSha: string,
    state: DirectDeployState,
    over: { failureCode?: DirectDeployFailureCode; updatedAt?: Date } = {},
  ) {
    const row = await adminDb.directDeploy.create({
      data: {
        workspaceId: fx.workspaceId,
        projectRepositoryId: repositoryId,
        commitSha,
        state,
        ...(over.failureCode ? { failureCode: over.failureCode } : {}),
      },
    });
    if (over.updatedAt) {
      await adminDb.$executeRaw`UPDATE "direct_deploy" SET "updated_at" = ${over.updatedAt} WHERE "id" = ${row.id}`;
    }
    return row.id;
  }

  /** The change record of a job, as the confirm and the job's settle leave it. */
  async function recordFor(jobId: string, creditsSpent?: number) {
    await adminDb.buildRecord.create({
      data: {
        workspaceId: fx.workspaceId,
        userId: fx.ownerId,
        choiceId: `choice-${jobId}`,
        projectId: fx.projectId,
        repositoryId,
        hostingUseCase: 'internal_tool',
        outcome: 'launched',
        claimedAt: new Date(),
      },
    });
    const { changeRecordId } = await directChangeService.recordConfirmedChange({
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      projectRepositoryId: repositoryId,
      requestedByUserId: fx.ownerId,
      changeText: 'Add a due date.',
    });
    await directChangeService.attachChangeJob(changeRecordId, jobId, {
      workspaceId: fx.workspaceId,
    });
    if (creditsSpent !== undefined) {
      await adminDb.directChange.update({ where: { id: changeRecordId }, data: { creditsSpent } });
    }
    return changeRecordId;
  }

  async function reader(): Promise<{ userId: string; workspaceId: string }> {
    const user = await createTestUser();
    await adminDb.workspaceMembership.create({
      data: { userId: user.id, workspaceId: fx.workspaceId, workspaceRole: 'member' },
    });
    return { userId: user.id, workspaceId: fx.workspaceId };
  }

  beforeEach(async () => {
    await truncateAuthTables();
    vi.restoreAllMocks();
    fx = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
    repositoryId = await seedRepository(fx);
  });
  afterAll(async () => {
    await db.$disconnect();
    await adminDb.$disconnect();
  });

  it('answers the typed reading of a running change and writes no row', async () => {
    const startedAt = new Date(Date.now() - 5000);
    const jobId = await changeJob({ startedAt });
    await seedEvents(fx, jobId, [{ stage: 'change_entities_schema' }, { stage: 'change_screens' }]);
    const before = await countRows();

    const reading = await read(jobId);
    expect(reading).toEqual({
      mode: 'change',
      jobId,
      status: 'running',
      state: 'running',
      reason: null,
      startedAt: startedAt.toISOString(),
      endedAt: null,
      events: [
        {
          sequenceNumber: 1,
          stage: 'change_entities_schema',
          text: 'Updating the structure that stores your data.',
          createdAt: expect.any(String),
        },
        {
          sequenceNumber: 2,
          stage: 'change_screens',
          text: 'Updating the screens you will use.',
          createdAt: expect.any(String),
        },
      ],
      currentStage: 'change_screens',
      failingStage: null,
      deploy: null,
      creditsSpent: null,
      stoppedByName: null,
      canRetryDeploy: false,
      canRetryChange: false,
    });
    expect(await countRows()).toEqual(before);
    expect(await adminDb.directChange.count()).toBe(0);
  });

  it('reads queued before the job starts, from its creation', async () => {
    const createdAt = new Date(Date.now() - 1000);
    const jobId = await changeJob({ status: 'queued', startedAt: null, createdAt });
    expect(await read(jobId)).toMatchObject({
      state: 'queued',
      currentStage: null,
      startedAt: createdAt.toISOString(),
      events: [],
    });
  });

  it('reads stalled only once no change stage event has been recorded for longer than the wait', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const old = new Date(NOW - WAIT * 5);
    const atTheWait = await changeJob({ startedAt: old });
    await seedEvents(fx, atTheWait, [
      { stage: 'change_entities_schema', createdAt: new Date(NOW - WAIT) },
    ]);
    const pastIt = await changeJob({ startedAt: old });
    await seedEvents(fx, pastIt, [
      { stage: 'change_entities_schema', createdAt: new Date(NOW - WAIT - 1) },
    ]);
    const freshStart = await changeJob({ startedAt: new Date(NOW - WAIT) });
    const queuedLong = await changeJob({
      status: 'queued',
      startedAt: null,
      createdAt: new Date(NOW - WAIT - 1),
    });
    expect((await read(atTheWait))!.state).toBe('running');
    expect((await read(pastIt))!.state).toBe('stalled');
    expect((await read(freshStart))!.state).toBe('running');
    expect((await read(queuedLong))!.state).toBe('stalled');
  });

  it('shows no first-build stage and no finishing event in a change reading', async () => {
    const jobId = await changeJob({
      status: 'failed',
      reason: 'The write failed.',
      endedAt: new Date(),
    });
    await seedEvents(fx, jobId, [
      { stage: 'change_entities_schema' },
      { stage: 'reading_idea' },
      { stage: 'change_screens' },
      { stage: 'finishing' },
    ]);
    const reading = (await read(jobId))!;
    expect(reading.events.map((event) => [event.sequenceNumber, event.stage])).toEqual([
      [1, 'change_entities_schema'],
      [3, 'change_screens'],
    ]);
    expect(reading).toMatchObject({
      state: 'failed',
      reason: 'The write failed.',
      currentStage: 'change_screens',
      failingStage: 'change_screens',
      deploy: null,
      canRetryChange: true,
      canRetryDeploy: false,
    });
  });

  it('names no failing stage for a job that failed before its first change stage', async () => {
    const jobId = await changeJob({ status: 'failed', endedAt: new Date() });
    expect(await read(jobId)).toMatchObject({
      state: 'failed',
      failingStage: null,
      currentStage: null,
      reason: null,
    });
  });

  it('carries the stored reason line of a job that has not ended', async () => {
    const jobId = await changeJob({ reason: 'A path was refused.' });
    expect(await read(jobId)).toMatchObject({ state: 'running', reason: 'A path was refused.' });
  });

  it('reads a job stopped for no credit as stopped, with no retry of either kind', async () => {
    const jobId = await changeJob({
      status: 'stopped_for_no_credit',
      reason: 'Out of credit.',
      endedAt: new Date(),
    });
    await seedEvents(fx, jobId, [{ stage: 'change_entities_schema' }]);
    expect(await read(jobId)).toMatchObject({
      state: 'stopped_for_no_credit',
      failingStage: null,
      canRetryChange: false,
      canRetryDeploy: false,
    });
  });

  it('reads every deploy state of a succeeded change distinctly', async () => {
    const done = { status: 'succeeded' as const, endedAt: new Date() };
    const goingOnline = await changeJob({ ...done, commitSha: 'c'.repeat(40) });
    const goingId = await seedDeploy('c'.repeat(40), 'going_online');
    const online = await changeJob({ ...done, commitSha: 'd'.repeat(40) });
    const onlineId = await seedDeploy('d'.repeat(40), 'online');
    const failed = await changeJob({ ...done, commitSha: 'e'.repeat(40) });
    const failedId = await seedDeploy('e'.repeat(40), 'failed', { failureCode: 'release_failed' });
    for (const jobId of [goingOnline, online, failed]) {
      await seedEvents(
        fx,
        jobId,
        CHANGE_STAGES.map((stage) => ({ stage })),
      );
    }

    expect(await read(goingOnline)).toMatchObject({
      state: 'running',
      currentStage: 'deploy',
      failingStage: null,
      deploy: { id: goingId, state: 'going_online', failureReason: null },
      canRetryDeploy: false,
      canRetryChange: false,
    });
    expect(await read(online)).toMatchObject({
      state: 'live',
      currentStage: 'deploy',
      failingStage: null,
      deploy: { id: onlineId, state: 'online', failureReason: null },
      canRetryDeploy: false,
    });
    expect(await read(failed)).toMatchObject({
      state: 'failed',
      status: 'succeeded',
      currentStage: 'deploy',
      failingStage: 'deploy',
      deploy: { id: failedId, state: 'failed', failureReason: 'release_failed' },
      canRetryDeploy: true,
      canRetryChange: false,
    });
  });

  it('reads the deploy of the change’s own commit, never the newest deploy', async () => {
    const first = await changeJob({
      status: 'succeeded',
      endedAt: new Date(),
      commitSha: 'c'.repeat(40),
    });
    await seedDeploy('c'.repeat(40), 'online');
    await seedDeploy('f'.repeat(40), 'failed', { failureCode: 'unknown' });
    expect(await read(first)).toMatchObject({ state: 'live', deploy: { state: 'online' } });
  });

  it('reads a succeeded change with no deploy record as running, then stalled: never live, never failed', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const commitSha = 'c'.repeat(40);
    const justEnded = await changeJob({
      status: 'succeeded',
      commitSha,
      startedAt: new Date(NOW - WAIT * 5),
      endedAt: new Date(NOW - WAIT),
    });
    expect(await read(justEnded)).toMatchObject({
      state: 'running',
      currentStage: 'deploy',
      deploy: null,
      canRetryDeploy: false,
    });
    await adminDb.generationJob.update({
      where: { id: justEnded },
      data: { endedAt: new Date(NOW - WAIT - 1) },
    });
    expect(await read(justEnded)).toMatchObject({ state: 'stalled', deploy: null });

    // A succeeded job that somehow holds no commit has no deploy to read.
    const noCommit = await changeJob({ status: 'succeeded', endedAt: new Date(NOW - 5) });
    await seedDeploy(commitSha, 'online');
    expect(await read(noCommit)).toMatchObject({ state: 'running', deploy: null });
  });

  it('reads a deploy still going online as running until the wait passes, and stalled after it', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const commitSha = 'c'.repeat(40);
    const jobId = await changeJob({
      status: 'succeeded',
      commitSha,
      startedAt: new Date(NOW - WAIT * 9),
      endedAt: new Date(NOW - WAIT * 8),
    });
    const deployId = await seedDeploy(commitSha, 'going_online', {
      updatedAt: new Date(NOW - WAIT),
    });
    expect((await read(jobId))!.state).toBe('running');
    await adminDb.$executeRaw`UPDATE "direct_deploy" SET "updated_at" = ${new Date(NOW - WAIT - 1)} WHERE "id" = ${deployId}`;
    expect((await read(jobId))!.state).toBe('stalled');
  });

  it("takes the credits figure from the run's own credit record, never the change record", async () => {
    const jobId = await changeJob();
    await recordFor(jobId, 12);
    expect((await read(jobId))!.creditsSpent).toBeNull();
    await adminDb.buildRecord.deleteMany();
    await seedRunCredit(fx, jobId, 0);
    expect((await read(jobId))!.creditsSpent).toBe(0);
    await adminDb.directRunCredit.updateMany({ data: { creditsSpent: 31 } });
    expect((await read(jobId))!.creditsSpent).toBe(31);
  });

  it.each(['stopped', 'paused'] as const)(
    'reads a %s change as itself however long ago, with nothing failing and nothing to retry',
    async (status) => {
      const old = new Date(Date.now() - WAIT * 9);
      const stop = { stopRequestedByUserId: fx.ownerId, stopRequestedAt: old };
      const jobId = await changeJob({
        status,
        startedAt: old,
        endedAt: status === 'stopped' ? old : null,
        ...stop,
      });
      await seedEvents(fx, jobId, [
        { stage: 'change_entities_schema', createdAt: old },
        { stage: 'finishing', createdAt: old },
      ]);
      const owner = await adminDb.user.findUniqueOrThrow({ where: { id: fx.ownerId } });
      const reading = await read(jobId);
      expect(reading).toMatchObject({
        status,
        state: status,
        currentStage: 'change_entities_schema',
        failingStage: null,
        deploy: null,
        stoppedByName: status === 'stopped' ? owner.name : null,
        canRetryDeploy: false,
        canRetryChange: false,
      });
      expect(reading!.events).toHaveLength(1);
      expect(await read(jobId)).toEqual(reading);

      const silent = await changeJob({ status, startedAt: old });
      expect(await read(silent)).toMatchObject({ currentStage: null, stoppedByName: null });
    },
  );

  it.each(TAKEN_DOWN)('offers neither retry once the app %s', async (_name, data) => {
    const failedJob = await changeJob({ status: 'failed', endedAt: new Date() });
    await recordFor(failedJob);
    const commitSha = 'c'.repeat(40);
    const failedDeploy = await changeJob({ status: 'succeeded', endedAt: new Date(), commitSha });
    await seedDeploy(commitSha, 'failed', { failureCode: 'image_build_failed' });
    expect(await read(failedJob)).toMatchObject({ canRetryChange: true });
    expect(await read(failedDeploy)).toMatchObject({ canRetryDeploy: true });
    await adminDb.buildRecord.updateMany({ data });
    expect(await read(failedJob)).toMatchObject({ state: 'failed', canRetryChange: false });
    expect(await read(failedDeploy)).toMatchObject({ state: 'failed', canRetryDeploy: false });
  });

  it('offers neither retry to a reader without the deploy permission', async () => {
    const commitSha = 'c'.repeat(40);
    const failedDeploy = await changeJob({ status: 'succeeded', endedAt: new Date(), commitSha });
    await seedDeploy(commitSha, 'failed', { failureCode: 'image_build_failed' });
    const failedJob = await changeJob({ status: 'failed', endedAt: new Date() });
    const member = await reader();
    expect(
      await buildProgressService.readChangeRun(failedDeploy, fx.projectId, member),
    ).toMatchObject({ state: 'failed', failingStage: 'deploy', canRetryDeploy: false });
    expect(await buildProgressService.readChangeRun(failedJob, fx.projectId, member)).toMatchObject(
      { state: 'failed', canRetryChange: false, canRetryDeploy: false },
    );
    expect(await read(failedJob)).toMatchObject({ canRetryChange: true, canRetryDeploy: false });
  });

  it('answers null for another project’s job, another workspace’s job, a missing job and a first-build job', async () => {
    const mine = await changeJob();
    const sibling = await createTestProject({
      workspaceId: fx.workspaceId,
      actorUserId: fx.ownerId,
      identifier: 'SIB',
    });
    const other = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
    const foreign = await seedJob(other, { mode: 'change' });
    const firstBuild = await seedJob(fx, { repositoryId });

    expect(await buildProgressService.readChangeRun(mine, sibling.id, scope())).toBeNull();
    expect(await read(foreign)).toBeNull();
    expect(await read('no-such-job')).toBeNull();
    expect(await read(firstBuild)).toBeNull();
    expect(
      await buildProgressService.readChangeRun(mine, fx.projectId, {
        userId: other.ownerId,
        workspaceId: other.workspaceId,
      }),
    ).toBeNull();
  });

  it('readJobRun answers each mode its own reading, and null for a job the project does not own', async () => {
    const change = await changeJob();
    const firstBuild = await seedJob(fx, {
      repositoryId,
      status: 'running',
      startedAt: new Date(),
    });
    expect(await buildProgressService.readJobRun(change, fx.projectId, scope())).toMatchObject({
      mode: 'change',
      jobId: change,
    });
    const build = await buildProgressService.readJobRun(firstBuild, fx.projectId, scope());
    expect(build).toEqual(
      await buildProgressService.readJobProgress(firstBuild, fx.projectId, scope()),
    );
    expect(build).not.toHaveProperty('mode');
    expect(await buildProgressService.readJobRun('no-such-job', fx.projectId, scope())).toBeNull();
  });

  it('readCurrentChangeRun answers the reading of the app’s current change, and null when it has none', async () => {
    expect(await buildProgressService.readCurrentChangeRun(fx.projectId, scope())).toBeNull();

    const older = await changeJob({ status: 'failed', endedAt: new Date() });
    const olderRecord = await recordFor(older);
    await adminDb.directChange.update({
      where: { id: olderRecord },
      data: { createdAt: new Date(Date.now() - 60_000) },
    });
    await adminDb.buildRecord.deleteMany();
    const current = await changeJob();
    await recordFor(current, 3);
    const before = await countRows();

    expect(await buildProgressService.readCurrentChangeRun(fx.projectId, scope())).toEqual(
      await read(current),
    );
    expect(await countRows()).toEqual(before);

    // A request refused before any job names no job, so it is never the current change.
    await directChangeService.recordRefusedChange({
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      projectRepositoryId: repositoryId,
      requestedByUserId: fx.ownerId,
      changeText: 'Another change.',
      refusalCode: 'no_credit',
    });
    expect((await buildProgressService.readCurrentChangeRun(fx.projectId, scope()))!.jobId).toBe(
      current,
    );
  });
});
