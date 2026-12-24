import type { PlanChangeSessionDto } from '@/lib/dto/planChange';
import { classifyFailedWaitingTurn } from '@/lib/planChange/failedWaitingTurn';
import {
  sessionWaitingState,
  type SessionWaitingRow,
  type SessionWaitingState,
} from '@/lib/planChange/sessionWaitingState';

// WHAT FINISHES A `stopped` PLAN (Bug MOTIR-13457).
//
// A walk closes `stopped` in more than one way (Bug MOTIR-11701), and the plan's status does
// not say which. Its SESSION does, and each surface that names the way on has to read it:
//
//   - `resume`  → the session holds a failure with a job to continue. Resume continues it, and
//                 a message is refused until it does.
//   - `reply`   → the session is open and refuses no message: the walk RETURNED with a question
//                 (`walkReturned`, which records no failure), or motir-ai said the failed
//                 attempt cannot be continued. Resume is refused; the next message carries on.
//   - `discard` → neither. The plan has no open session, or its failure has no Motir job behind
//                 it (an MCP author's plan), which holds the composer AND refuses Resume.
//
// PURE — no I/O. The two readers below normalise a stored row and the browser's session DTO
// onto one rule, so the plan page and the overlay cannot disagree about it.

export type StoppedPlanWayOn = 'resume' | 'reply' | 'discard';

function wayOnOf(facts: {
  waiting: SessionWaitingState;
  /** The failure holds the composer (`classifyFailedWaitingTurn` → `refuse_resume`). */
  holdsComposer: boolean;
  hasResumableJob: boolean;
}): StoppedPlanWayOn {
  if (facts.waiting === 'ended') return 'discard';
  if (facts.waiting !== 'failed' || !facts.holdsComposer) return 'reply';
  return facts.hasResumableJob ? 'resume' : 'discard';
}

/** The way on, from the stored rows — what the plan review carries (`stoppedWayOn`). */
export function stoppedPlanWayOn(
  plan: { id: string; sourceJobId: string | null; createdAt: Date },
  session:
    | (SessionWaitingRow & { failedJobId: string | null; failureResumable: boolean | null })
    | null,
): StoppedPlanWayOn {
  if (!session) return 'discard';
  const waiting = sessionWaitingState(session);
  return wayOnOf({
    waiting,
    holdsComposer:
      classifyFailedWaitingTurn({
        waiting,
        failedJobId: session.failedJobId,
        failureResumable: session.failureResumable,
        plans: [{ ...plan, status: 'stopped' }],
      }) === 'refuse_resume',
    // The same two tests the Resume door makes before it spends a job.
    hasResumableJob: session.failedJobId !== null && plan.sourceJobId === session.failedJobId,
  });
}

/**
 * The same answer from the thread the overlay is showing. The overlay re-reads its session in
 * places it does not re-read the plan (a refused Resume), and its failure line is drawn from the
 * session, so the bar beside that line reads the session too.
 */
export function stoppedPlanWayOnOfThread(
  session: Pick<PlanChangeSessionDto, 'endedAt' | 'failure'>,
): StoppedPlanWayOn {
  const { endedAt, failure } = session;
  return wayOnOf({
    waiting: endedAt ? 'ended' : failure ? 'failed' : 'open',
    // Absent ⇒ true on both, as every reader of the DTO takes them.
    holdsComposer: failure?.resumable !== false,
    hasResumableJob: failure?.hasResumableJob !== false,
  });
}
