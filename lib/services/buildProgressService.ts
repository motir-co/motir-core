import type { GenerationJob, Prisma } from '@/generated/prisma/client';
import type { BuildProgressState, GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import type { ChangeRunEventDto, ChangeRunReadingDto, JobRunReadingDto } from '@/lib/dto/changeRun';
import type { GenerationStageEventDto } from '@/lib/dto/hostedGeneration';
import { currentStageOf, deriveChangeRunState, failingStageOf } from '@/lib/hosting/changeRunState';
import { isChangeStage } from '@/lib/hosting/changeStageEvents';
import { isAppTakenDown } from '@/lib/hosting/expiredApp';
import { isGenerationStage } from '@/lib/hosting/generationStageEvents';
import { toBuildRecordDTO } from '@/lib/mappers/buildRecordMappers';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { directDeployRepository } from '@/lib/repositories/directDeployRepository';
import { directRunCreditRepository } from '@/lib/repositories/directRunCreditRepository';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { userRepository } from '@/lib/repositories/userRepository';
import type { BuildRecordScope } from '@/lib/services/buildRecordService';
import { directChangeService } from '@/lib/services/directChangeService';
import {
  GENERATION_STAGE_EVENTS_DEFAULT_PAGE,
  listGenerationStageEvents,
} from '@/lib/services/generationStageEventService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { withWorkspaceServiceContext, type WorkspaceContext } from '@/lib/workspaces/context';

// The read side of a direct build (Story MOTIR-8364 · MOTIR-13275): the project's build,
// a build by id, and what a generation job has reached. It writes nothing.
//
// Beside it, the read of a CHANGE run (Story MOTIR-9816 · MOTIR-13583): what a change job
// has reached and whether its commit is online. A change job's reading is its own shape
// (`mode: 'change'`); the first build's reading is unchanged.
//
// ⚠️ THE ROW POLICIES STOP AT THE WORKSPACE. `build_record`, `generation_job` and
// `generation_stage_event` are all workspace-scoped, and none narrows to a project, so
// every read here opens a workspace-bound transaction AND checks the caller's project.
// A row of another project answers null, exactly as a row that does not exist.

export type { BuildProgressState } from '@/lib/dto/buildProgress';
export type {
  ChangeRunReadingDto,
  ChangeRunStage,
  ChangeRunState,
  JobRunReadingDto,
} from '@/lib/dto/changeRun';

/**
 * A job that has shown no stage change for longer than this reads `stalled`: the three
 * minutes the progress design states (MOTIR-8369). Equality is not stalled, as in
 * `lib/plans/planProgress.ts`.
 */
export const BUILD_STALLED_AFTER_MS = 3 * 60 * 1000;

/** The job's start, or its creation while it has not started. */
function jobStart(job: GenerationJob): Date {
  return job.startedAt ?? job.createdAt;
}

/** The state from the stored status and the server's clock alone. */
function deriveState(
  job: GenerationJob,
  lastEvent: GenerationStageEventDto | undefined,
  now: number,
): BuildProgressState {
  if (job.status !== 'queued' && job.status !== 'running') return job.status;
  const lastSign = Math.max(
    jobStart(job).getTime(),
    lastEvent ? Date.parse(lastEvent.createdAt) : 0,
  );
  return now - lastSign > BUILD_STALLED_AFTER_MS ? 'stalled' : job.status;
}

/** Every stored event of the job: the shipped read is paged, so page until a short page. */
async function listAllEvents(
  jobId: string,
  tx: Prisma.TransactionClient,
): Promise<GenerationStageEventDto[]> {
  const events: GenerationStageEventDto[] = [];
  for (;;) {
    const page = await listGenerationStageEvents(
      jobId,
      { sinceSequence: events.at(-1)?.sequenceNumber ?? 0 },
      tx,
    );
    events.push(...page);
    if (page.length < GENERATION_STAGE_EVENTS_DEFAULT_PAGE) return events;
  }
}

/**
 * The stages the build itself reached. Settling appends `finishing` however a job ends, so
 * on a job that ended without succeeding that event marks the end and is not a stage it
 * reached: read as one, it would name every failure as failing while finishing.
 */
function stagesReached(
  job: GenerationJob,
  events: GenerationStageEventDto[],
): GenerationStageEventDto[] {
  const endedShort =
    job.status === 'failed' || job.status === 'stopped_for_no_credit' || job.status === 'stopped';
  return endedShort ? events.filter((event) => event.stage !== 'finishing') : events;
}

/** What the run spent and who stopped it, by one rule for a first build and a change. */
async function runFacts(
  job: GenerationJob,
  tx: Prisma.TransactionClient,
): Promise<Pick<GenerationJobProgressDto, 'creditsSpent' | 'stoppedByName'>> {
  const credit = await directRunCreditRepository.findByGenerationJobId(job.id, tx);
  // A stop can be asked for and the job still end another way, so the state decides.
  const stoppedBy = job.status === 'stopped' ? job.stopRequestedByUserId : null;
  const [person] = stoppedBy ? await userRepository.findByIds([stoppedBy], tx) : [];
  return { creditsSpent: credit?.creditsSpent ?? null, stoppedByName: person?.name ?? null };
}

/** The first build's reading of a job the caller's project owns. */
async function buildProgressReading(
  job: GenerationJob,
  tx: Prisma.TransactionClient,
): Promise<GenerationJobProgressDto> {
  const events = stagesReached(job, await listAllEvents(job.id, tx));
  const record = await buildRecordRepository.findByGenerationJobId(job.id, tx);
  const lastEvent = events.at(-1);
  return {
    jobId: job.id,
    status: job.status,
    reason: job.reason,
    startedAt: jobStart(job).toISOString(),
    endedAt: job.endedAt?.toISOString() ?? null,
    events,
    // This read is the first build's: a change stage is not one of its five rows.
    currentStage: lastEvent && isGenerationStage(lastEvent.stage) ? lastEvent.stage : null,
    state: deriveState(job, lastEvent, Date.now()),
    ...(await runFacts(job, tx)),
    buildRecordId: record?.id ?? null,
  };
}

/** The job's stored change stage events: no first-build stage and no `finishing` event. */
async function listChangeEvents(
  jobId: string,
  tx: Prisma.TransactionClient,
): Promise<ChangeRunEventDto[]> {
  const events: ChangeRunEventDto[] = [];
  for (const event of await listAllEvents(jobId, tx)) {
    const { stage } = event;
    if (isChangeStage(stage)) events.push({ ...event, stage });
  }
  return events;
}

/** The project's app expired or is being taken down, so nothing of it can be tried again. */
async function appTakenDown(projectId: string, tx: Prisma.TransactionClient): Promise<boolean> {
  const record = await buildRecordRepository.findByProjectId(projectId, tx);
  return record !== null && isAppTakenDown(record);
}

/**
 * The reading of a change-mode job the caller's project owns. The deploy record is the
 * one of the change's own commit, never the project's newest; the credits figure is the
 * run's own credit record's. Nothing is computed and no gateway is called.
 */
async function changeRunReading(
  job: GenerationJob,
  scope: WorkspaceContext,
  tx: Prisma.TransactionClient,
): Promise<ChangeRunReadingDto> {
  const events = await listChangeEvents(job.id, tx);
  const lastEvent = events.at(-1);
  const lastStage = lastEvent?.stage ?? null;
  const deploy =
    job.status === 'succeeded' && job.commitSha
      ? await directDeployRepository.findByCommit(job.projectRepositoryId, job.commitSha, tx)
      : null;
  const canDeploy = await projectAccessService.canActorDeployApp(scope.workspaceId, scope, tx);
  const deployState = deploy?.state ?? null;
  // The record is read only where there is something failed to retry.
  const canRetry =
    canDeploy &&
    (job.status === 'failed' || deployState === 'failed') &&
    !(await appTakenDown(job.projectId, tx));
  return {
    mode: 'change',
    jobId: job.id,
    status: job.status,
    state: deriveChangeRunState({
      jobPhase: job.status,
      jobStartedAtMs: jobStart(job).getTime(),
      jobEndedAtMs: job.endedAt?.getTime() ?? null,
      lastStageEventAtMs: lastEvent ? Date.parse(lastEvent.createdAt) : null,
      deployState,
      deployUpdatedAtMs: deploy?.updatedAt.getTime() ?? null,
      nowMs: Date.now(),
      stalledAfterMs: BUILD_STALLED_AFTER_MS,
    }),
    reason: job.reason,
    startedAt: jobStart(job).toISOString(),
    endedAt: job.endedAt?.toISOString() ?? null,
    events,
    currentStage: currentStageOf(job.status, lastStage),
    failingStage: failingStageOf(job.status, lastStage, deployState),
    deploy: deploy
      ? { id: deploy.id, state: deploy.state, failureReason: deploy.failureCode }
      : null,
    ...(await runFacts(job, tx)),
    canRetryDeploy: canRetry && deployState === 'failed',
    canRetryChange: canRetry && job.status === 'failed',
  };
}

/** The job when `projectId` owns it; null for another project's, another workspace's or no job. */
async function findOwnedJob(
  generationJobId: string,
  projectId: string,
  tx: Prisma.TransactionClient,
): Promise<GenerationJob | null> {
  const job = await generationJobRepository.findById(generationJobId, tx);
  return job && job.projectId === projectId ? job : null;
}

export const buildProgressService = {
  /** The project's build record, the newest when it holds more than one; null when it has none. */
  async readProjectBuild(
    projectId: string,
    scope: BuildRecordScope,
  ): Promise<BuildRecordDTO | null> {
    const row = await withWorkspaceServiceContext(scope.workspaceId, (tx) =>
      buildRecordRepository.findByProjectId(projectId, tx),
    );
    return row ? toBuildRecordDTO(row) : null;
  },

  /** The record by id when `projectId` owns it; null for another project's, another workspace's or no record. */
  async readOwnedBuild(
    buildRecordId: string,
    projectId: string,
    scope: BuildRecordScope,
  ): Promise<BuildRecordDTO | null> {
    const row = await withWorkspaceServiceContext(scope.workspaceId, (tx) =>
      buildRecordRepository.findByIdInProject(buildRecordId, projectId, tx),
    );
    return row ? toBuildRecordDTO(row) : null;
  },

  /** What a job of `projectId` has reached; null when that project does not own the job. */
  async readJobProgress(
    generationJobId: string,
    projectId: string,
    scope: BuildRecordScope,
  ): Promise<GenerationJobProgressDto | null> {
    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const job = await findOwnedJob(generationJobId, projectId, tx);
      return job ? buildProgressReading(job, tx) : null;
    });
  },

  /**
   * What a change run of `projectId` has reached; null when that project does not own
   * the job, and null for a first-build job. `scope` names the reader, whose `app:deploy`
   * decides the two retry flags.
   */
  async readChangeRun(
    generationJobId: string,
    projectId: string,
    scope: WorkspaceContext,
  ): Promise<ChangeRunReadingDto | null> {
    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const job = await findOwnedJob(generationJobId, projectId, tx);
      return job?.mode === 'change' ? changeRunReading(job, scope, tx) : null;
    });
  },

  /** The reading of the app's current change; null when it has none, or none that names a job. */
  async readCurrentChangeRun(
    projectId: string,
    scope: WorkspaceContext,
  ): Promise<ChangeRunReadingDto | null> {
    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const current = await directChangeService.readCurrentChange(
        projectId,
        { workspaceId: scope.workspaceId },
        tx,
      );
      const jobId = current?.change.generationJobId;
      if (!jobId) return null;
      const job = await findOwnedJob(jobId, projectId, tx);
      return job?.mode === 'change' ? changeRunReading(job, scope, tx) : null;
    });
  },

  /**
   * What the progress route answers for a job of `projectId`: the change run reading for
   * a change-mode job, the first build's reading for any other; null when that project
   * does not own the job.
   */
  async readJobRun(
    generationJobId: string,
    projectId: string,
    scope: WorkspaceContext,
  ): Promise<JobRunReadingDto | null> {
    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const job = await findOwnedJob(generationJobId, projectId, tx);
      if (!job) return null;
      return job.mode === 'change'
        ? changeRunReading(job, scope, tx)
        : buildProgressReading(job, tx);
    });
  },
};
