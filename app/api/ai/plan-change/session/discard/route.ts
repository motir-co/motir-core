import { NextResponse } from 'next/server';

import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { getActiveProject } from '@/lib/projects';
import { planSessionDiscardService } from '@/lib/services/planSessionDiscardService';
import {
  mapPlanChangeError,
  missingSessionId,
  noActiveProject,
  readSessionId,
} from '../../_errors';

// POST /api/ai/plan-change/session/discard — DISCARD a failed planning session (Bug MOTIR-13020).
//
// The person's own ending of a failed attempt, from the To resume entry or from the failure
// notice in the overlay: one door for both. Returns `{ sessionId, outcome }`, `ended` when the
// session is over and `cleared` when it stays open for a plan that waits beside the failed walk.
// Refusals: `NOT_SESSION_OWNER` (403), `RESUME_ALREADY_STARTED` (409, an attempt is running now),
// `PLAN_SESSION_ENDED` / `SESSION_NOT_FAILED` (409).
//
// NOT rate-limited, deliberately: it submits no model job, so it spends nothing.
// HTTP only (4-layer): one service call, typed errors mapped.
export async function POST(req: Request): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) return noActiveProject();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ code: 'BAD_REQUEST', error: 'Invalid JSON body.' }, { status: 400 });
  }
  const sessionId = readSessionId((body as { sessionId?: unknown })?.sessionId);
  if (!sessionId) return missingSessionId();

  try {
    const result = await planSessionDiscardService.discard(ctx, sessionId);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    const mapped = mapPlanChangeError(err);
    if (mapped) return mapped;
    throw err;
  }
}
