import { NextResponse } from 'next/server';
import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { getActiveProject } from '@/lib/projects';
import { directChangeConversationService } from '@/lib/services/directChangeConversationService';
import { badRequest, mapDirectChangeError, noActiveProject, projectMismatch } from '../_errors';

// POST /api/apps/change/settle (Story MOTIR-9816 · MOTIR-13579) — land Motir's reply for
// a job a person turn submitted. Body `{ projectId, jobId }`. The Change conversation
// posts an unanswered turn's job id here while its reply has not landed.
//
// Answers `{ outcome, thread, runningChange, canSend }`: the reply landed, had already
// landed, the job is still pending, or it failed with nothing appended — always beside
// the thread as it stands. Replay-safe: one job writes one reply however often, and
// from however many tabs, it is settled.
//
// Needs `app:deploy`, like the send: it appends a turn. Not rate-limited: it reads a
// job and submits none.
export async function POST(request: Request): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) return noActiveProject();

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return badRequest('Invalid JSON body.');
  }
  const body = (raw ?? {}) as { projectId?: unknown; jobId?: unknown };
  if (typeof body.jobId !== 'string' || body.jobId === '') {
    return badRequest('`jobId` is required.');
  }
  if (typeof body.projectId !== 'string' || body.projectId === '') {
    return badRequest('`projectId` is required.');
  }
  if (body.projectId !== ctx.projectId) return projectMismatch();

  try {
    const settled = await directChangeConversationService.settleTurn(ctx, body.jobId);
    return NextResponse.json(settled, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    const mapped = mapDirectChangeError(err);
    if (mapped) return mapped;
    throw err;
  }
}
