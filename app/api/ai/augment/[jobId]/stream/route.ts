import { NextResponse } from 'next/server';
import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { getActiveProject } from '@/lib/projects';
import { aiPlanEditsService } from '@/lib/services/aiPlanEditsService';
import { relayPlanJob } from '@/lib/ai/planJobRelay';
import { planSessionEndService } from '@/lib/services/planSessionEndService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { aiPlanGateErrorResponse } from '@/lib/ai/planGateResponse';

// NOT rate-limited, deliberately (MOTIR-2597): this route READS a job whose cost was already
// paid at submit time, where the `ai:generate` ceiling was spent. A limiter here would refuse a
// caller mid-generation — cutting off the answer they have already been charged for — without
// ever preventing a single provider call.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> },
): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) {
    return NextResponse.json(
      { code: 'NO_ACTIVE_PROJECT', error: 'No active project.' },
      { status: 404 },
    );
  }

  const { jobId } = await params;

  // `ai:plan` (Story MOTIR-2291 · Subtask MOTIR-2359) — asserted BEFORE the
  // stream opens, so the refusal is a real HTTP status and no SSE frame is ever
  // written to an actor who may not plan.
  //
  // ⚠️ WHAT THIS GATE DOES AND DOES NOT ESTABLISH. It establishes that the caller
  // may plan in THEIR OWN project. It does NOT establish that the job belongs to
  // that project: a jobId is still readable across projects by an actor who has
  // one, because motir-ai answers `GET /v1/jobs/:id` with no tenant filter. The
  // id is now SENT (see `getJob` / `streamJob`); MOTIR-2360 is the card that makes
  // motir-ai enforce it.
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

  return relayPlanJob(aiPlanEditsService.streamAugment(jobId, ctx.projectId), {
    jobId,
    coreProjectId: ctx.projectId,
    settleFailed: (end) => planSessionEndService.settleFailedJob(jobId, ctx, end),
  });
}
