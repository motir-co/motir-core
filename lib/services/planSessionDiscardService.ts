import type { Prisma } from '@/generated/prisma/client';
import type { ProjectContext } from '@/lib/projects';
import {
  NotSessionOwnerError,
  PlanSessionEndedError,
  PlanSessionNotFoundError,
  ResumeAlreadyStartedError,
  SessionNotFailedError,
  GuideSessionNotPlannableError,
} from '@/lib/planChange/errors';
import { isUnfinishedWalkStatus, sessionWaitingState } from '@/lib/planChange/sessionWaitingState';
import { planChangeSessionRepository } from '@/lib/repositories/planChangeSessionRepository';
import { planRepository } from '@/lib/repositories/planRepository';
import { planStepRepository } from '@/lib/repositories/planStepRepository';
import { endSessionWithin } from '@/lib/services/planSessionEndService';
import { planRevisionsService } from '@/lib/services/planRevisionsService';
import { planTargetLockService } from '@/lib/services/planTargetLockService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { withWorkspaceContext } from '@/lib/workspaces/context';

// DISCARDING A FAILED PLANNING SESSION (Bug MOTIR-13020; design `design/workbench/design-notes.md`
// § 43).
//
// A failed attempt waits in To resume until its person resumes it. Some of them can never be
// resumed (an MCP author's session has no motir-ai job to continue), and some are simply not
// wanted any more. This is the one act that clears them: the person's own ending of the failed
// attempt, from To resume or from behind Open.
//
// WHO: the same people who may resume it — the session's starter, or a project manager
// (`ai:configure`).
//
// WHAT, in ONE transaction under the existing lock order (PLAN, then SESSION):
//   * the session holds no plan that waits for a decision → the session ENDS as `discarded`
//     through the one end operation: its unfinished plan (if any) is declined `discarded` by the
//     person, its target locks are released and each card goes back to the status it was parked
//     from. A session with no plan row at all ends the same way;
//   * another plan waits (`planned` / `stale`) → the session does NOT end: ending it would drop
//     that plan from To resume and give back the cards it holds. Only the failed walk's own
//     unfinished plan is declined `discarded` and its plan-held locks released, and the failure
//     is cleared. The waiting plan stays openable and decidable.
//
// RACES: every judgement is re-made under the locks. A Resume that bound first leaves the session
// no longer failed (an attempt is running) → refused as `ResumeAlreadyStartedError`; a session
// ended meanwhile → `PlanSessionEndedError`. A Discard that wins leaves the session ended (or its
// walk plan declined), so the producer's next write — a resumed job's callback, an MCP author's
// next call — resolves no running plan or finds an ended session and is refused.

export type PlanSessionDiscardOutcome = 'ended' | 'cleared';

export interface PlanSessionDiscardResult {
  sessionId: string;
  /** `ended` — the session is over; `cleared` — it stays open for the plan that waits. */
  outcome: PlanSessionDiscardOutcome;
}

/** Decline the failed walk's own unfinished plans as the person's discard, inside the tx. */
async function discardWalkPlansWithin(
  tx: Prisma.TransactionClient,
  sessionId: string,
  pctx: ProjectContext,
  now: Date,
): Promise<void> {
  const undecided = await planRepository.listUndecidedBySessions([sessionId], tx);
  for (const plan of undecided) {
    if (!isUnfinishedWalkStatus(plan.status)) continue;
    await planRepository.update(
      plan.id,
      { status: 'declined', decidedAt: now, decidedById: pctx.userId, decisionReason: 'discarded' },
      tx,
    );
    // A decided plan has no session running: its steps go with the decision.
    await planStepRepository.deleteForPlan(plan.id, tx);
    await planRevisionsService.recordRevision(
      {
        planId: plan.id,
        changeKind: 'declined',
        changedById: pctx.userId,
        diff: { decisionReason: 'discarded', sessionDiscard: true },
      },
      tx,
    );
    await planTargetLockService.releaseForPlanWithin(
      plan.id,
      { userId: pctx.userId, workspaceId: pctx.workspaceId },
      tx,
      { system: true },
    );
  }
}

export const planSessionDiscardService = {
  /**
   * DISCARD a failed-waiting session — the caller's own, or any in the project for a project
   * manager. Refusals are typed: `PlanSessionNotFoundError`, `NotSessionOwnerError`,
   * `PlanSessionEndedError`, `ResumeAlreadyStartedError` (an attempt is running now) and
   * `SessionNotFailedError` (the session waits on nothing).
   */
  async discard(pctx: ProjectContext, sessionId: string): Promise<PlanSessionDiscardResult> {
    const actor = { userId: pctx.userId, workspaceId: pctx.workspaceId };
    await projectAccessService.assertPermission(pctx.projectId, actor, 'ai:plan');
    // Read BEFORE the transaction: `getPermissions` opens its own context (see `precheck` in the
    // resume service for why a second pooled connection must not be taken while one is held).
    const held = await projectAccessService.getPermissions(pctx.projectId, actor);
    const mayDiscardAny = held.has('ai:configure');

    return withWorkspaceContext(
      { userId: pctx.userId, workspaceId: pctx.workspaceId, projectId: pctx.projectId },
      async (tx) => {
        const session = await planChangeSessionRepository.findByIdInProject(
          sessionId,
          pctx.projectId,
          pctx.workspaceId,
          tx,
        );
        if (!session) throw new PlanSessionNotFoundError(sessionId);
        if (session.origin === 'guide') throw new GuideSessionNotPlannableError(session.id);
        if (session.endedAt) throw new PlanSessionEndedError(session.id);
        if (session.createdById !== pctx.userId && !mayDiscardAny) {
          throw new NotSessionOwnerError(session.id);
        }

        // PLAN lock, then SESSION lock — the order every decision and end body takes.
        const latestPlanId = await planRepository.findLatestIdBySession(session.id, tx);
        if (latestPlanId) await planRepository.lockById(latestPlanId, tx);
        if (!(await planChangeSessionRepository.lockById(session.id, tx))) {
          throw new PlanSessionNotFoundError(session.id);
        }
        const fresh = await planChangeSessionRepository.findById(session.id, pctx.workspaceId, tx);
        if (!fresh) throw new PlanSessionNotFoundError(session.id);
        const state = sessionWaitingState(fresh);
        if (state === 'ended') throw new PlanSessionEndedError(fresh.id);
        if (state !== 'failed') {
          // A Resume bound first (its attempt is running) or the session never failed.
          if (fresh.lastJobId) throw new ResumeAlreadyStartedError(fresh.id, fresh.lastJobId);
          throw new SessionNotFailedError(fresh.id);
        }

        const now = new Date();
        const waiting = await planRepository.countAwaitingDecisionBySession(fresh.id, null, tx);
        if (waiting > 0) {
          await discardWalkPlansWithin(tx, fresh.id, pctx, now);
          await planChangeSessionRepository.clearFailure(fresh.id, tx);
          return { sessionId: fresh.id, outcome: 'cleared' as const };
        }
        await endSessionWithin(tx, fresh.id, pctx.workspaceId, 'discarded', {
          endedById: pctx.userId,
          actor,
          now,
        });
        return { sessionId: fresh.id, outcome: 'ended' as const };
      },
    );
  },
};
