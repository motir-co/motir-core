import type { ChangeRunReadingDto, ChangeRunStage } from '@/lib/dto/changeRun';
import { CHANGE_RUN_DEPLOY_STAGE, CHANGE_RUN_STAGES } from '@/lib/hosting/changeRunState';
import { CHANGE_STAGES } from '@/lib/hosting/changeStageEvents';
import type { StageMark } from './StageRow';

// What the Change run status is showing (Story MOTIR-9816 · MOTIR-13585), from the change
// run reading alone. Pure, and total over the job's status crossed with the deploy's
// state: a reading it cannot place answers `unreadable`, never the nearest state it knows.
//
// ⚠️ LIVE IS TWO FACTS, NOT ONE WORD. A change is live only where its job ended succeeded
// AND the deploy of its own commit reads online. The reading's `state` is taken for one
// thing only, the stall, which is a matter of time the server alone measures.

export type ChangeRunView =
  | 'queued'
  | 'running'
  | 'stalled'
  | 'live'
  | 'failed'
  | 'stopped_for_no_credit'
  | 'stopped'
  /** Waiting on the 80% check-in. Not an end: a person's answer moves it on. */
  | 'paused'
  | 'unreadable';

export interface ChangeRunRow {
  stage: ChangeRunStage;
  mark: StageMark;
  /** The row the run is at now. */
  current: boolean;
}

export interface ChangeRunPhase {
  state: ChangeRunView;
  /** The four rows in order; empty when the reading cannot be placed. */
  rows: ChangeRunRow[];
  /** The stage a failed run failed at, or a stopped run stopped at; null otherwise. */
  failingStage: ChangeRunStage | null;
}

const UNREADABLE: ChangeRunPhase = { state: 'unreadable', rows: [], failingStage: null };

const MOVING: Partial<Record<ChangeRunView, StageMark>> = {
  queued: 'inProgress',
  running: 'inProgress',
  stalled: 'inProgress',
  failed: 'failed',
  stopped_for_no_credit: 'stopped',
  stopped: 'stopped',
};

/** The rendered state, before the rows. Null is a reading that cannot be placed. */
function viewOf(reading: ChangeRunReadingDto): ChangeRunView | null {
  const stalled = reading.state === 'stalled';
  switch (reading.status) {
    case 'queued':
      return stalled ? 'stalled' : 'queued';
    case 'running':
      return stalled ? 'stalled' : 'running';
    case 'failed':
      return 'failed';
    case 'stopped_for_no_credit':
    case 'stopped':
    case 'paused':
      return reading.status;
    case 'succeeded':
      // No deploy record yet: the change is on its way online.
      if (reading.deploy === null) return stalled ? 'stalled' : 'running';
      switch (reading.deploy.state) {
        case 'going_online':
          return stalled ? 'stalled' : 'running';
        case 'online':
          return 'live';
        case 'failed':
          return 'failed';
        default:
          return null;
      }
    default:
      return null;
  }
}

export function changeRunPhaseOf(reading: ChangeRunReadingDto | null): ChangeRunPhase {
  if (!reading) return UNREADABLE;
  const state = viewOf(reading);
  if (state === null) return UNREADABLE;

  const jobDone = reading.status === 'succeeded';
  const deployFailed = jobDone && state === 'failed';
  const ended = state === 'failed' || state === 'stopped_for_no_credit' || state === 'stopped';
  // Once the job has succeeded the run is at the deploy, whatever stage it reported last.
  // A run that ended before it reported any stage ended at the first one.
  const reported: ChangeRunStage | null = jobDone ? CHANGE_RUN_DEPLOY_STAGE : reading.currentStage;
  // A paused run has not begun the stage it reported last, so it is at none.
  const paused = state === 'paused';
  const at = paused ? null : (reported ?? (ended ? CHANGE_STAGES[0] : null));
  const reached = new Set<ChangeRunStage>(reading.events.map((event) => event.stage));

  const rows = CHANGE_RUN_STAGES.map((stage): ChangeRunRow => {
    const current = stage === at && state !== 'live';
    if (stage === CHANGE_RUN_DEPLOY_STAGE) {
      if (state === 'live') return { stage, mark: 'done', current: false };
      if (deployFailed) return { stage, mark: 'failed', current };
      return { stage, mark: jobDone ? 'inProgress' : 'waiting', current };
    }
    // A job that succeeded finished every stage, one it never reported included.
    if (jobDone) return { stage, mark: 'done', current: false };
    if (current) return { stage, mark: MOVING[state] ?? 'waiting', current };
    const done = reached.has(stage) && !(paused && stage === reported);
    return { stage, mark: done ? 'done' : 'waiting', current: false };
  });

  return { state, rows, failingStage: ended ? at : null };
}

/** The run has ended: nothing it reports can change. `stalled` is not an end. */
export function isSettledChangeRun(state: ChangeRunView): boolean {
  return (
    state === 'live' ||
    state === 'failed' ||
    state === 'stopped_for_no_credit' ||
    state === 'stopped'
  );
}
