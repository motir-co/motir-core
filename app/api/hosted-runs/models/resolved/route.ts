import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { hostedRunPickerService, MAX_RESOLVED_CARDS } from '@/lib/services/hostedRunPickerService';

// GET /api/hosted-runs/models/resolved?cards=KEY,KEY (Bug MOTIR-12500) — what each named
// card's hosted doors preselect: `{ cards: { KEY: { resolved, review } } }`. `resolved` is
// the model a Continue or Fix with no model runs on (the card's difficulty, through the
// project, organisation and platform layers); `review` the model a *Review with Motir
// agent* with no model runs on (the organisation's Review agent, else the platform's).
// A surface of many cards — the Workbench — asks once for every door it draws, so each
// door opens on the model an untouched press would run.
//
// Thin HTTP layer (CLAUDE.md 4-layer): the compliant-session gate (401 signed out), the
// parameter check, ONE service call. A key the caller cannot browse answers both null,
// exactly like a key that names nothing. motir-ai unreachable is the models read's own
// 503 code; more than MAX_RESOLVED_CARDS keys is a 400 rather than a silent cut.
export async function GET(request: Request): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;

  const raw = new URL(request.url).searchParams.get('cards') ?? '';
  const keys = raw
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (keys.length === 0 || keys.length > MAX_RESOLVED_CARDS) {
    return NextResponse.json(
      {
        code: 'BAD_REQUEST',
        error: `\`cards\` must name between 1 and ${MAX_RESOLVED_CARDS} work items.`,
      },
      { status: 400, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }

  const read = await hostedRunPickerService.readCardResolutions(keys, gate.ctx);
  if (read.state === 'unavailable') {
    return NextResponse.json(
      {
        code: 'hosted_models_unavailable',
        error: 'The models a Motir agent run may use could not be read. Try again shortly.',
      },
      { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
  return NextResponse.json(
    { cards: read.cards },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
