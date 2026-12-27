import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { InvalidAppsCursorError } from '@/lib/hosting/errors';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { appsRoomService } from '@/lib/services/appsRoomService';

// GET /api/projects/[key]/apps?cursor= (Story MOTIR-13080 · MOTIR-13360) — the next page of
// the project's running built apps, for the Show more control of the Apps settings room.
// `project:browse` gated in the service: a caller who cannot browse the project is answered
// the same 404 as a key that names no project. Thin HTTP transport: parse, one service
// call, map typed errors. The answer is one person's view of a project, so nothing between
// the server and the browser may keep it.

export async function GET(
  req: Request,
  { params }: { params: Promise<{ key: string }> },
): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;

  const { key } = await params;
  // An absent and an empty `cursor` both ask for the first page.
  const cursor = new URL(req.url).searchParams.get('cursor') || null;

  try {
    const page = await appsRoomService.listRunningAppsPage(key, cursor, gate.ctx);
    return NextResponse.json(page, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    if (err instanceof ProjectNotFoundError) {
      return NextResponse.json({ code: 'PROJECT_NOT_FOUND', error: err.message }, { status: 404 });
    }
    if (err instanceof InvalidAppsCursorError) {
      return NextResponse.json({ code: 'INVALID_CURSOR', error: err.message }, { status: 400 });
    }
    throw err;
  }
}
