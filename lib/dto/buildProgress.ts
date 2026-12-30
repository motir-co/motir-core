// DTO for a generation job's progress (Story MOTIR-8364 · MOTIR-13275) — what the
// build page polls. Dates are ISO-8601, so the server render and the poll carry one shape.
import type { GenerationJobStatus } from '@/generated/prisma/client';
import type { GenerationStageEventDto } from '@/lib/dto/hostedGeneration';
import type { GenerationStage } from '@/lib/hosting/generationStageEvents';

/**
 * What the server says the job is doing. `stalled` is derived, never stored. `stopped` ended
 * at a person's request; `paused` waits on the check-in's answer and is not an end.
 */
export type BuildProgressState =
  | 'queued'
  | 'running'
  | 'stalled'
  | 'succeeded'
  | 'failed'
  | 'stopped_for_no_credit'
  | 'stopped'
  | 'paused';

export interface GenerationJobProgressDto {
  jobId: string;
  /** The stored status; `state` is the reading a surface renders. */
  status: GenerationJobStatus;
  /** Why the job failed or stopped; null before it ends. */
  reason: string | null;
  /** The job's start, or its creation while it has not started. */
  startedAt: string;
  /** Null while it runs. */
  endedAt: string | null;
  /** Every stored stage event, in sequence order. */
  events: GenerationStageEventDto[];
  /** The last event's stage; null before the first. */
  currentStage: GenerationStage | null;
  state: BuildProgressState;
  /** The run's own credit record's figure, live while it runs; null when it has no record. */
  creditsSpent: number | null;
  /** The current name of who stopped a `stopped` job; null in every other state, and when no account resolves. */
  stoppedByName: string | null;
  /** The build record that names this job; null for a job no record names. */
  buildRecordId: string | null;
}
