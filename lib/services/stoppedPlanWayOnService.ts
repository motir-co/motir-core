import type { Plan, PlanChangeSession, Prisma } from '@/generated/prisma/client';
import {
  stoppedPlanWayOn,
  stoppedPlanWayOnForViewer,
  type StoppedPlanWayOnForViewer,
} from '@/lib/planChange/stoppedPlanWayOn';
import { projectAccessService } from '@/lib/services/projectAccessService';

/** The plan columns the rule reads. */
export type StoppedPlanFacts = Pick<
  Plan,
  'id' | 'projectId' | 'workspaceId' | 'sourceJobId' | 'createdAt'
>;

/** The session columns the rule reads. */
export type StoppedPlanSessionFacts = Pick<
  PlanChangeSession,
  | 'origin'
  | 'createdById'
  | 'endedAt'
  | 'failedAt'
  | 'awaitingPersonSince'
  | 'failedJobId'
  | 'failureResumable'
>;

/**
 * What finishes a `stopped` plan AS ONE READER SEES IT (Bugs MOTIR-13457 · MOTIR-13462) — the
 * one read behind the plan review and the plan hold, so an item and the plan holding it give
 * the same answer. `readerId` is null for a Visitor and for a system mover.
 *
 * The permission read is made only for the starter of an ended conversation. `mayPlanIn`
 * keeps its answer per project for a caller that asks about many plans.
 */
export async function readStoppedPlanWayOn(
  plan: StoppedPlanFacts,
  session: StoppedPlanSessionFacts | null,
  readerId: string | null,
  tx: Prisma.TransactionClient,
  mayPlanIn: Map<string, boolean> = new Map(),
): Promise<StoppedPlanWayOnForViewer> {
  const wayOn = stoppedPlanWayOn(plan, session);
  // Who is reading matters only once the conversation has ended.
  if (!session?.endedAt || wayOn !== 'reply') return wayOn;
  const startedByViewer = readerId !== null && session.createdById === readerId;
  let mayPlan = false;
  if (startedByViewer) {
    const known = mayPlanIn.get(plan.projectId);
    mayPlan =
      known ??
      (
        await projectAccessService.getPermissions(
          plan.projectId,
          { userId: readerId, workspaceId: plan.workspaceId },
          tx,
        )
      ).has('ai:plan');
    mayPlanIn.set(plan.projectId, mayPlan);
  }
  return stoppedPlanWayOnForViewer(wayOn, { sessionEnded: true, startedByViewer, mayPlan });
}
