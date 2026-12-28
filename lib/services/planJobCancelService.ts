import { cancelJob } from '@/lib/ai/motirAiClient';

// THE JOB OF A PLAN A PERSON JUST ENDED (Bug MOTIR-8411).
//
// A hosted planning job learns nothing when its plan is declined: core refuses its every
// later write (`PLAN_NOT_GENERATING`), but only at the write, after the reads and the model
// turns that led to it are paid for, and a job still queued would start later against a plan
// already ended. motir-ai stops a canceled job at the next turn of any of its sessions, so
// the one thing owed is to tell it.

/** The plan a person ended while its job was still writing it. */
export interface EndedPlanJob {
  id: string;
  projectId: string;
  sourceJobId: string | null;
}

/**
 * Cancel the job that was writing `plan`, AFTER the transaction that ended the plan commits.
 *
 * Best effort: the person's decision already stands, so a cancel that could not be made is
 * logged with its reason and never thrown. A plan with no hosted job (an MCP author's) has
 * nothing to cancel. A job that finished meanwhile is left as it is by motir-ai.
 */
export async function cancelJobOfEndedPlan(plan: EndedPlanJob): Promise<void> {
  if (!plan.sourceJobId) return;
  try {
    await cancelJob(plan.sourceJobId, plan.projectId);
  } catch (err) {
    console.warn(
      `[planJobCancel] plan ${plan.id} was ended by a person, but its job ${plan.sourceJobId} could not be canceled in motir-ai`,
      err,
    );
  }
}
