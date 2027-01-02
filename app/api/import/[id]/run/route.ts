import { NextResponse } from 'next/server';
import { importService } from '@/lib/services/importService';
import { importErrorResponse } from '@/lib/import/httpErrors';
import type { ImportConnectionConfig } from '@/lib/dto/import';
import type { ImportMapping } from '@/lib/import/engine/types';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';

// POST /api/import/:id/run (Story 7.16 · MOTIR-941) — START the import and answer
// 202 with it. The run is a background job (MOTIR-13898): leaving the page does not
// end it, `GET /api/import/:id` says how far it is, and `POST …/stop` ends it.
// Body: `{ mapping?, connection }` (mapping falls back to the one stored at preview).
//
// Refused before it starts: an unknown id (404), no `import:run` (403), a source
// that is not connected (422), an import already running (409).

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { ctx } = gate;

  const { id } = await params;
  let body: { mapping?: ImportMapping; connection?: ImportConnectionConfig };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ code: 'INVALID_BODY' }, { status: 400 });
  }
  if (!body.connection || typeof body.connection !== 'object') {
    return NextResponse.json({ code: 'INVALID_BODY' }, { status: 400 });
  }

  try {
    const started = await importService.startRun(
      id,
      { mapping: body.mapping, connection: body.connection },
      ctx,
    );
    return NextResponse.json(started, { status: 202 });
  } catch (err) {
    return importErrorResponse(err);
  }
}
