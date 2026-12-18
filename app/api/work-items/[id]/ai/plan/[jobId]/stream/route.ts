import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { getActiveProject } from '@/lib/projects';
import { contextualPlanningService } from '@/lib/services/contextualPlanningService';
import { relayPlanJob } from '@/lib/ai/planJobRelay';
import { planSessionEndService } from '@/lib/services/planSessionEndService';
import type { JobStreamEvent } from '@/lib/ai/types';
import { mapContextualPlanError, noActiveProject } from '../../_errors';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { aiPlanGateErrorResponse } from '@/lib/ai/planGateResponse';

// GET /api/work-items/[id]/ai/plan/[jobId]/stream — relay a contextual planning
// job's progress to the embedded panel as SSE (7.12.3 · MOTIR-909).
//
// Browsers stream from CORE, never from motir-ai (the open-core invariant): the
// motir-ai client is `server-only`, so this route is structurally the only way
// the events reach a browser. On terminal, the proposed delta rides the job
// RESULT, which the shipped job route reads — this channel carries progress.
//
// The anchor is re-gated on subscribe. A separate request is a separate
// authorization: a permission that held when the turn was submitted is not
// evidence it still holds now, and an SSE connection is long-lived.
//
// The relay itself is shared with `/api/ai/augment/[jobId]/stream`
// (`lib/ai/planJobRelay.ts`).
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; jobId: string }> },
): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) return noActiveProject();

  const { id, jobId } = await params;

  // `ai:plan` (Story MOTIR-2291 · Subtask MOTIR-2359) — asserted BEFORE the
  // stream opens, so the refusal is a real HTTP status and no SSE frame is ever
  // written to an actor who may not plan.
  //
  // ⚠️ WHAT THIS GATE DOES AND DOES NOT ESTABLISH. It establishes that the caller
  // may plan in THEIR OWN project. It does NOT establish that the job belongs to
  // that project: motir-ai answers `GET /v1/jobs/:id` with no tenant filter, so a
  // jobId is still readable across projects by an actor who has one. The core
  // project id is now SENT on every read and stream; MOTIR-2360 is the card that
  // makes motir-ai enforce it.
  try {
    await projectAccessService.assertPermission(
      ctx.projectId,
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      'ai:plan',
    );
  } catch (err) {
    const gate = aiPlanGateErrorResponse(err);
    if (gate) return gate;
    throw err;
  }

  let generator: AsyncGenerator<JobStreamEvent>;
  try {
    generator = await contextualPlanningService.streamPlanJob(id, jobId, ctx);
  } catch (err) {
    const mapped = mapContextualPlanError(err);
    if (mapped) return mapped;
    throw err;
  }

  return relayPlanJob(generator, {
    jobId,
    coreProjectId: ctx.projectId,
    settleFailed: (end) => planSessionEndService.settleFailedJob(jobId, ctx, end),
  });
}
