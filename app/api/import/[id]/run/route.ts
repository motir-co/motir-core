import { NextResponse } from 'next/server';
import { importService } from '@/lib/services/importService';
import { importErrorResponse } from '@/lib/import/httpErrors';
import type { ImportRunProgress } from '@/lib/import/engine/importPersistService';
import type { ImportConnectionConfig } from '@/lib/dto/import';
import type { ImportMapping } from '@/lib/import/engine/types';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';

// POST /api/import/:id/run (Story 7.16 · MOTIR-941) — execute the import (the
// SLICE-A engine with writes ON) and STREAM progress as newline-delimited JSON
// (one `item` event per issue, then a final `summary`). Thin HTTP over
// `importService.run`. Body: `{ mapping?, connection }` (mapping falls back to
// the one stored at preview).
//
// The generator is PRIMED before the streaming response is constructed, so a
// pre-run failure — unknown id (404), no edit access (403), source not connected
// (422), or an already-running import (409) — is returned as a real status code
// rather than a mid-stream error on a 200.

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

  // Aborted once the reader has gone (the tab closed, the person pressed Stop):
  // by the request while the first issue is on its way, by the stream after that.
  const reader = new AbortController();
  const signal = AbortSignal.any([req.signal, reader.signal]);

  let gen: AsyncGenerator<ImportRunProgress>;
  let first: IteratorResult<ImportRunProgress>;
  try {
    gen = await importService.run(
      id,
      { mapping: body.mapping, connection: body.connection, signal },
      ctx,
    );
    // Prime — runs the run-status guard + the first issue, so 4xx lands here.
    first = await gen.next();
  } catch (err) {
    // Nobody is left to read an answer; 499 is "client closed request".
    if (signal.aborted) return new Response(null, { status: 499 });
    return importErrorResponse(err);
  }

  const encoder = new TextEncoder();
  const line = (p: ImportRunProgress) => encoder.encode(`${JSON.stringify(p)}\n`);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        if (!first.done) controller.enqueue(line(first.value));
        for (;;) {
          const next = await gen.next();
          if (next.done || signal.aborted) break;
          controller.enqueue(line(next.value));
        }
      } catch (err) {
        if (signal.aborted) return;
        // A failure AFTER streaming began — the status is already 200; surface it
        // as a terminal error event rather than dropping the connection silently.
        // No `summary` follows it, which is how the client knows the run failed.
        controller.enqueue(
          line({
            type: 'item',
            externalId: '(run)',
            plan: 'create',
            workItemKey: null,
            warnings: [],
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        // Ends the run where it stands, so the import is not left `running`; a run
        // that already ended ignores it.
        await gen.return(undefined);
        if (!reader.signal.aborted) controller.close();
      }
    },
    cancel() {
      reader.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
    },
  });
}
