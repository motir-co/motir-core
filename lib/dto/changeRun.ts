// DTOs for a change run's reading (Story MOTIR-9816 · MOTIR-13583) — what the build page
// polls while a change to a directly built app is written and goes online. The
// change-side twin of `lib/dto/buildProgress.ts`. Dates are ISO-8601.
import type {
  DirectDeployFailureCode,
  DirectDeployState,
  GenerationJobStatus,
} from '@/generated/prisma/client';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import type { ChangeStage } from '@/lib/hosting/changeStageEvents';
import type { ChangeRunStage, ChangeRunState } from '@/lib/hosting/changeRunState';

export type { ChangeRunStage, ChangeRunState } from '@/lib/hosting/changeRunState';

/** One change stage the job reached. */
export interface ChangeRunEventDto {
  /** One more than the job's previous event; the first is 1. */
  sequenceNumber: number;
  stage: ChangeStage;
  /** The sentence stored with the event. */
  text: string;
  createdAt: string;
}

/** The deploy record of the change's own commit. */
export interface ChangeDeployReading {
  id: string;
  state: DirectDeployState;
  /** Why the deploy failed; null unless it did. */
  failureReason: DirectDeployFailureCode | null;
}

export interface ChangeRunReadingDto {
  /** What tells this reading from a first build's, which carries no `mode`. */
  mode: 'change';
  jobId: string;
  /** The change job's stored status; `state` is the reading a surface renders. */
  status: GenerationJobStatus;
  state: ChangeRunState;
  /** The job's stored reason line; null when none has been stored. */
  reason: string | null;
  /** The job's start, or its creation while it has not started. */
  startedAt: string;
  /** Null while the job runs. */
  endedAt: string | null;
  /** The job's stored change stage events, in sequence order. */
  events: ChangeRunEventDto[];
  /** The last change stage the job reported, or the deploy once the job succeeded. */
  currentStage: ChangeRunStage | null;
  /** Where a failed change failed; null in every other state. */
  failingStage: ChangeRunStage | null;
  /** Null until the change has a commit and that commit has a deploy record. */
  deploy: ChangeDeployReading | null;
  /** The run's own credit record's figure, live while it runs; null when it has no record. */
  creditsSpent: number | null;
  /** The current name of who stopped a `stopped` job; null in every other state, and when no account resolves. */
  stoppedByName: string | null;
  /** The deploy failed and the reader may retry it; false once the app has expired. */
  canRetryDeploy: boolean;
  /** The change job failed and the reader may ask for the change again; false once the app has expired. */
  canRetryChange: boolean;
}

/** What the progress route answers: a first build's reading, or a change's. */
export type JobRunReadingDto = GenerationJobProgressDto | ChangeRunReadingDto;
