// DTO types for the Change conversation's thread (Story MOTIR-9816 · MOTIR-13579).
// What crosses the route boundary: no workspace id, and dates as ISO strings.

import type { GenerationJobStatus } from '@/generated/prisma/client';

/** Who wrote a turn: the person, or Motir. */
export type DirectChangeTurnRoleDto = 'user' | 'assistant';

/** What a turn is: a person's message, or one of Motir's three replies. */
export type DirectChangeTurnKindDto =
  | 'message'
  | 'clarifying_question'
  | 'change_summary'
  | 'change_scope_refusal';

/** One question of a clarifying-question turn, with the answers that settle it. */
export interface DirectChangeQuestionDto {
  text: string;
  suggestedAnswers: string[];
}

export interface DirectChangeTurnDto {
  id: string;
  /** The turn's place in the thread; turns are listed in this order. */
  sequenceNumber: number;
  role: DirectChangeTurnRoleDto;
  kind: DirectChangeTurnKindDto;
  /** The person's words, the questions, the change restated, or the refusal. */
  text: string;
  /** A clarifying question's questions; empty for every other turn. */
  questions: DirectChangeQuestionDto[];
  /** A change-scope refusal's named parts; empty for every other turn. */
  outOfScope: string[];
  /** The motir-ai job a person turn submitted, or a Motir turn answered; null before the submit answers. */
  jobId: string | null;
  createdAt: string;
}

/** The app's one thread. `id` is null while the app has no thread yet. */
export interface DirectChangeThreadDto {
  id: string | null;
  turns: DirectChangeTurnDto[];
}

/** The change being written for the app right now. */
export interface DirectChangeRunningDto {
  changeId: string;
  jobId: string;
  jobStatus: GenerationJobStatus;
  changeText: string;
}

/** The thread read: the turns, the running change, and what the caller may ask for. */
export interface DirectChangeThreadReadDto {
  thread: DirectChangeThreadDto;
  runningChange: DirectChangeRunningDto | null;
  /** The caller holds `app:deploy` and the app can still be changed. */
  canSend: boolean;
  /** The app expired, or is being taken down: the thread can be read and nothing asked. */
  appExpired: boolean;
  /**
   * The latest turn's id when it is a change summary the caller may confirm now: they
   * hold `app:deploy`, the app has not expired, no change is running, and its change has not already been
   * written. Null otherwise. The Confirm-and-write control is drawn from this alone.
   */
  confirmableSummaryTurnId: string | null;
}

/** What a confirm, or a retry, answers: the change record it wrote and the job writing it. */
export interface DirectChangeStartedDto {
  changeId: string;
  /** The change job's id: the one the change run status polls. */
  jobId: string;
}

/** What a send answers: the appended (or re-run) turn and the job that answers it. */
export interface DirectChangeSendDto {
  jobId: string;
  turn: DirectChangeTurnDto;
}

/** How a settle ended. */
export type DirectChangeSettleOutcome =
  /** Motir's reply was appended by this call. */
  | 'landed'
  /** The reply had already landed; nothing was appended. */
  | 'already_landed'
  /** The job is still queued or running; nothing was appended. */
  | 'pending'
  /** The job failed, was cancelled, or answered nothing usable; nothing was appended. */
  | 'failed'
  /** The app's thread never submitted this job; nothing was read or appended. */
  | 'unknown_job';

/** What a settle answers: how it ended, beside the thread as it stands. */
export interface DirectChangeSettleDto extends DirectChangeThreadReadDto {
  outcome: DirectChangeSettleOutcome;
}
