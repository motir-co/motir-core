import type { PlanChangeSessionDto } from '@/lib/dto/planChange';
import { carriesWaitingPlan } from '@/lib/planning/sessionCarry';
import { classifySessionTurn } from '@/lib/planChange/classifySessionTurn';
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
//                 An ENDED conversation takes one too: the message carries the plan it left
//                 into a new session (`startCopied`, AMENDMENT 23 §6).
//   - `discard` → neither. The plan has no conversation: no session at all, or one another door
//                 opened (a generation, an expand, the cadence, MCP), where a message starts a
//                 SECOND plan. Or its failure has no Motir job behind it, which holds the
//                 composer AND refuses Resume.
//
// Only its STARTER may carry an ended conversation's plan, so what a VIEWER reads there has a
// fourth answer, `starter`: it can be continued, by someone else.
//
// PURE — no I/O. The two readers below normalise a stored row and the browser's session DTO
// onto one rule, so the plan page and the overlay cannot disagree about it.

export type StoppedPlanWayOn = 'resume' | 'reply' | 'discard';
/** The way on as one viewer reads it. */
export type StoppedPlanWayOnForViewer = StoppedPlanWayOn | 'starter';

/**
 * Whether a message in a session of this origin continues its stopped plan — the submit
 * door's own routing, asked of an OPEN session: an ended one's plan is carried into a new
 * session first, and only a `conversation` can be (`startCopied`).
 */
function messageRevises(origin: string): boolean {
  const latestUndecided = { id: '', status: 'stopped' as const };
  return classifySessionTurn({ origin, endedAt: null, latestUndecided }).kind === 'revise';
}

function wayOnOf(facts: {
  waiting: SessionWaitingState;
  origin: string;
  /** The failure holds the composer (`classifyFailedWaitingTurn` → `refuse_resume`). */
  holdsComposer: boolean;
  hasResumableJob: boolean;
}): StoppedPlanWayOn {
  if (facts.waiting !== 'failed' || !facts.holdsComposer) {
    return messageRevises(facts.origin) ? 'reply' : 'discard';
  }
  return facts.hasResumableJob ? 'resume' : 'discard';
}

/** The way on, from the stored rows, whoever is reading. */
export function stoppedPlanWayOn(
  plan: { id: string; sourceJobId: string | null; createdAt: Date },
  session:
    | (SessionWaitingRow & {
        origin: string;
        failedJobId: string | null;
        failureResumable: boolean | null;
      })
    | null,
): StoppedPlanWayOn {
  if (!session) return 'discard';
  const waiting = sessionWaitingState(session);
  return wayOnOf({
    waiting,
    origin: session.origin,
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
 * Narrows {@link stoppedPlanWayOn} to one viewer — what the plan review carries
 * (`stoppedWayOn`). It narrows an ENDED conversation's `reply`: `startCopied` takes its
 * starter alone, and only while they may plan. An OPEN one takes any member's message, and a
 * viewer who may not plan reads there what finishes the plan, not an offer to them.
 */
export function stoppedPlanWayOnForViewer(
  wayOn: StoppedPlanWayOn,
  viewer: { sessionEnded: boolean; startedByViewer: boolean; mayPlan: boolean },
): StoppedPlanWayOnForViewer {
  if (wayOn !== 'reply' || !viewer.sessionEnded) return wayOn;
  if (!viewer.startedByViewer) return 'starter';
  return viewer.mayPlan ? 'reply' : 'discard';
}

/**
 * The same answer from the thread the overlay is showing. The overlay re-reads its session in
 * places it does not re-read the plan (a refused Resume), and its failure line is drawn from the
 * session, so the bar beside that line reads the session too.
 */
export function stoppedPlanWayOnOfThread(
  session: PlanChangeSessionDto,
  readOnly: boolean,
): StoppedPlanWayOnForViewer {
  const { endedAt, failure } = session;
  const wayOn = wayOnOf({
    waiting: endedAt ? 'ended' : failure ? 'failed' : 'open',
    origin: session.origin,
    // Absent ⇒ true on both, as every reader of the DTO takes them.
    holdsComposer: failure?.resumable !== false,
    hasResumableJob: failure?.hasResumableJob !== false,
  });
  return stoppedPlanWayOnForViewer(wayOn, {
    sessionEnded: Boolean(endedAt),
    startedByViewer: session.startedByViewer !== false,
    // The predicate that draws the composer, so the bar never names one that is not there.
    mayPlan: carriesWaitingPlan(session, readOnly),
  });
}
