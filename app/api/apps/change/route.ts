import { NextResponse } from 'next/server';
import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { getActiveProject } from '@/lib/projects';
import { enforceAiRateLimit } from '@/lib/rateLimit/aiGuard';
import { directChangeConversationService } from '@/lib/services/directChangeConversationService';
import { badRequest, mapDirectChangeError, noActiveProject, projectMismatch } from './_errors';

const noStore = { 'Cache-Control': 'private, no-store' };

// GET /api/apps/change?projectId=<id> (Story MOTIR-9816 · MOTIR-13579) — the Change
// conversation of a directly built app: its thread's turns in order, the change being
// written for it, and whether the caller may send. The build page reads it.
//
// The project and workspace come from the active-project context. `projectId` names the
// project the page was drawn for: a page left open on another project answers the same
// 404 as a project the caller cannot see, so a turn is never read from, or sent to, a
// project other than the one on screen.
//
// Open to anyone who can browse the project (`project:browse`). A thread that does not
// exist yet answers 200 with no turns; a failed read answers a 5xx, never an empty thread.
export async function GET(request: Request): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) return noActiveProject();
  const projectId = new URL(request.url).searchParams.get('projectId');
  if (!projectId) return badRequest('`projectId` is required.');
  if (projectId !== ctx.projectId) return projectMismatch();

  try {
    const thread = await directChangeConversationService.readThread(ctx);
    return NextResponse.json(thread, { headers: noStore });
  } catch (err) {
    const mapped = mapDirectChangeError(err);
    if (mapped) return mapped;
    throw err;
  }
}

// POST /api/apps/change — send one turn. Body `{ projectId, text }` appends the
// person's turn and submits ONE `app_change_turn` job; `{ projectId, turnId }` re-runs
// an appended turn and appends nothing. Answers `{ jobId, turn }`.
//
// Needs `app:deploy`: a change that is written goes online by itself, so only a person
// who may put the app online may ask for one. Nothing is written to the app's
// repository here. Rate-limited like every door that spends the organization's AI credit.
export async function POST(request: Request): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) return noActiveProject();

  const limited = await enforceAiRateLimit(ctx, 'ai:generate');
  if (limited) return limited;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return badRequest('Invalid JSON body.');
  }
  const body = (raw ?? {}) as { projectId?: unknown; text?: unknown; turnId?: unknown };
  if (typeof body.projectId !== 'string' || body.projectId === '') {
    return badRequest('`projectId` is required.');
  }
  if (body.text !== undefined && body.text !== null && typeof body.text !== 'string') {
    return badRequest('`text` must be a string.');
  }
  if (body.turnId !== undefined && body.turnId !== null && typeof body.turnId !== 'string') {
    return badRequest('`turnId` must be a string.');
  }
  if (body.projectId !== ctx.projectId) return projectMismatch();

  try {
    const sent = await directChangeConversationService.sendTurn(ctx, {
      ...(typeof body.text === 'string' ? { text: body.text } : {}),
      ...(typeof body.turnId === 'string' && body.turnId !== '' ? { turnId: body.turnId } : {}),
    });
    return NextResponse.json(sent, { headers: noStore });
  } catch (err) {
    const mapped = mapDirectChangeError(err);
    if (mapped) return mapped;
    throw err;
  }
}
