import type { GenerationJob, Prisma } from '@/generated/prisma/client';
import type { BuildProgressState, GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import type { GenerationStageEventDto } from '@/lib/dto/hostedGeneration';
import { isGenerationStage } from '@/lib/hosting/generationStageEvents';
import { toBuildRecordDTO } from '@/lib/mappers/buildRecordMappers';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import type { BuildRecordScope } from '@/lib/services/buildRecordService';
import {
  GENERATION_STAGE_EVENTS_DEFAULT_PAGE,
  listGenerationStageEvents,
} from '@/lib/services/generationStageEventService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// The read side of a direct build (Story MOTIR-8364 · MOTIR-13275): the project's build,
// a build by id, and what a generation job has reached. It writes nothing.
//
// ⚠️ THE ROW POLICIES STOP AT THE WORKSPACE. `build_record`, `generation_job` and
// `generation_stage_event` are all workspace-scoped, and none narrows to a project, so
// every read here opens a workspace-bound transaction AND checks the caller's project.
// A row of another project answers null, exactly as a row that does not exist.

export type { BuildProgressState } from '@/lib/dto/buildProgress';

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
  const endedShort = job.status === 'failed' || job.status === 'stopped_for_no_credit';
  return endedShort ? events.filter((event) => event.stage !== 'finishing') : events;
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
      const job = await generationJobRepository.findById(generationJobId, tx);
      if (!job || job.projectId !== projectId) return null;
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
        buildRecordId: record?.id ?? null,
      };
    });
  },
};
