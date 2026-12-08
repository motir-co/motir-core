import type { WakeServiceName } from '@/lib/services/serviceWakeService';
import { wakeAndHold } from '@/lib/services/serviceWakeHoldService';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { deferRun } from './engine/defer';

// THE INDEX HAND-OFF WAKE (MOTIR-12665, story MOTIR-12567). The code-graph API,
// its worker and the precise worker may each sleep at 0 tasks. A hand-off sent to
// a sleeping API is answered by nobody, and the run would spend its retry budget
// until it dead-letters; so both hand-off steps — `runIndexHandoffSteps`' and the
// pull-request head job's — call this FIRST, before the source URL is minted.
//
// ⚠️ IT SITS INSIDE THE MEMOIZED HAND-OFF STEP, NOT BESIDE IT. Only the side
// effect is checkpointed (`docs/decisions/job-queue-foundation.md` §13): a
// deferral thrown inside a step is unrecorded, so the next pass re-runs the step
// from its first line — re-waking (free for an awake service) and minting a fresh
// URL — exactly as the `registration_in_progress` deferral already does. A wake
// step of its own would memoize an answer the next pass must ask again. And once
// the hand-off is recorded, later passes skip the step, so they wake nothing and
// hand off nothing twice. Every gate, the head read and the push comparison run
// before the step, so a paused, refused or no-op run wakes nothing, and the
// bearer URL is never minted before a wait of up to the hold's bound.
//
// ⚠️ ONLY A DEFAULT-BRANCH HAND-OFF RAISES THE PRECISE WORKER. motir-codegraph
// queues precise runs only after a DEFAULT-branch commit publishes, so only such
// a hand-off can lead to one; a pull-request head never does. The code-graph API
// is the one service waited on (the hold's rule); both workers are raised only.
//
// ⚠️ ONLY THE HOLD'S TYPED ERROR BECOMES A DEFERRAL. `ServiceStartingError` means
// "not up yet": a deferral refunds the attempt, so a slow start never spends the
// run's retry budget and never dead-letters the index job. Any other error is a
// bug and propagates, spending the budget as it should.

/** How long after an unanswered wake the run is tried again. */
export const INDEX_HANDOFF_WAKE_RETRY_MS = 10_000;

/** The services a hand-off wakes: the API (waited) and its worker, plus the precise worker for the default branch. */
export function indexHandoffWakeTargets(defaultBranch: boolean): WakeServiceName[] {
  return defaultBranch
    ? ['codegraph-api', 'codegraph-worker', 'precise-worker']
    : ['codegraph-api', 'codegraph-worker'];
}

/**
 * Wake what an index hand-off needs and hold until the code-graph API answers.
 * An unanswered wake defers the run {@link INDEX_HANDOFF_WAKE_RETRY_MS} later.
 */
export async function wakeForIndexHandoff(
  trigger: string,
  options: { defaultBranch: boolean },
): Promise<void> {
  try {
    await wakeAndHold(trigger, indexHandoffWakeTargets(options.defaultBranch));
  } catch (err) {
    if (!(err instanceof ServiceStartingError)) throw err;
    deferRun(
      new Date(Date.now() + INDEX_HANDOFF_WAKE_RETRY_MS),
      'index handoff: the code-graph service is starting',
    );
  }
}
