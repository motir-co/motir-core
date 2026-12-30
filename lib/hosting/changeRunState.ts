// What a change to a directly built app is doing (Story MOTIR-9816 · MOTIR-13583): the
// four stages a change can touch, and the ONE total function that reads a state from the
// change job's phase, its timestamps and the deploy record of its commit.
//
// A change run has a fourth row, the deploy. It is not a stage event: it is read from the
// deploy record, so it is in `CHANGE_RUN_STAGES` and not in `CHANGE_STAGES`. A change that
// is written goes online by itself, so there is no waiting state between the two: a job
// that succeeded and whose deploy is not online yet is still `running`.
//
// Pure and free of Prisma at runtime (the deploy state is a type), like its siblings, so
// every state can be asserted without a database.

import type { DirectDeployState } from '@/generated/prisma/client';
import { CHANGE_STAGES, type ChangeStage } from './changeStageEvents';

/** The key of the fourth row: the deploy of the change's commit. */
export const CHANGE_RUN_DEPLOY_STAGE = 'deploy' as const;

export type ChangeRunStage = ChangeStage | typeof CHANGE_RUN_DEPLOY_STAGE;

/** The four stages a change can touch, in the order it reaches them. */
export const CHANGE_RUN_STAGES: readonly ChangeRunStage[] = [
  ...CHANGE_STAGES,
  CHANGE_RUN_DEPLOY_STAGE,
];

/** What the server says the change is doing. `stalled` is derived, never stored. */
export type ChangeRunState =
  | 'queued'
  | 'running'
  | 'stalled'
  | 'live'
  | 'failed'
  | 'stopped_for_no_credit'
  | 'stopped'
  | 'paused';

/** The change job's stored phase. */
export type ChangeJobPhase =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'stopped_for_no_credit'
  | 'stopped'
  | 'paused';

export interface ChangeRunSigns {
  jobPhase: ChangeJobPhase;
  /** The job's start, or its creation while it has not started. */
  jobStartedAtMs: number;
  /** Null while the job runs. */
  jobEndedAtMs: number | null;
  /** The newest change stage event's time; null before the first. */
  lastStageEventAtMs: number | null;
  /** The state of the deploy record of the change's commit; null while there is none. */
  deployState: DirectDeployState | null;
  /** When that deploy record last moved; null while there is none. */
  deployUpdatedAtMs: number | null;
  nowMs: number;
  /** How long with no sign of movement reads `stalled`. Equality is not stalled. */
  stalledAfterMs: number;
}

/**
 * The state of a change run. Total over the job phase crossed with the deploy state.
 *
 * A job that ended failed, stopped or stopped for no credit reads as it ended, and a job
 * paused on its check-in reads `paused` however long it waits: a person is late, not the job.
 * A job that succeeded reads `live` only once its commit's deploy is online, and `failed` when that
 * deploy failed. Every other run is still moving: it reads `stalled` once its last sign
 * of movement is older than the wait. While the job is queued or running that sign is
 * the later of its start and its newest change stage event; once it has succeeded it is
 * the deploy record's last move, or the job's end while no deploy record exists.
 */
export function deriveChangeRunState(signs: ChangeRunSigns): ChangeRunState {
  const { jobPhase } = signs;
  if (
    jobPhase === 'failed' ||
    jobPhase === 'stopped_for_no_credit' ||
    jobPhase === 'stopped' ||
    jobPhase === 'paused'
  ) {
    return jobPhase;
  }

  let lastSign: number;
  let moving: ChangeRunState;
  if (jobPhase === 'succeeded') {
    if (signs.deployState === 'online') return 'live';
    if (signs.deployState === 'failed') return 'failed';
    lastSign = signs.deployUpdatedAtMs ?? signs.jobEndedAtMs ?? signs.jobStartedAtMs;
    moving = 'running';
  } else {
    lastSign = Math.max(signs.jobStartedAtMs, signs.lastStageEventAtMs ?? 0);
    moving = jobPhase;
  }
  return signs.nowMs - lastSign > signs.stalledAfterMs ? 'stalled' : moving;
}

/**
 * The stage the change is at: the last change stage the job reported (null before the
 * first), or the deploy once the job ended succeeded.
 */
export function currentStageOf(
  jobPhase: ChangeJobPhase,
  lastStage: ChangeStage | null,
): ChangeRunStage | null {
  return jobPhase === 'succeeded' ? CHANGE_RUN_DEPLOY_STAGE : lastStage;
}

/**
 * The stage a failed change failed at: the last change stage the job reached when the job
 * ended failed (null when it reported none), the deploy when the deploy record reads
 * failed, and null in every other state.
 */
export function failingStageOf(
  jobPhase: ChangeJobPhase,
  lastStage: ChangeStage | null,
  deployState: DirectDeployState | null,
): ChangeRunStage | null {
  if (jobPhase === 'failed') return lastStage;
  if (jobPhase === 'succeeded' && deployState === 'failed') return CHANGE_RUN_DEPLOY_STAGE;
  return null;
}
