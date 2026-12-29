import { NextResponse } from 'next/server';
import type { Prisma } from '@/generated/prisma/client';
import { GenerationReportRejectedError } from '@/lib/generationJob/errors';
import { generationJobService, type GenerationReport } from '@/lib/services/generationJobService';

// POST /api/generation-jobs/<id>/report (Story MOTIR-8361 · MOTIR-13155) — the
// container's callback: a stage it reached, the paths the path guard refused, or
// its result (the commit and the written entries, or the no-credit refusal).
//
// ⚠️ OUTSIDE `app/api/v1` ON PURPOSE. Every handler there goes through
// `withV1Route` and its API-token sign-in, which a per-job token cannot pass. The
// bearer here is the job's own report token, checked against its stored SHA-256
// hash; the job id says which workspace to bind.
//
// A stage report is answered with a `control` (MOTIR-13748), and with the `snapshot` a
// resumed run begins from; the service decides both and this route passes them through.
//
// ⚠️ A REPORT NEVER ENDS A JOB. It writes the report columns and the stage
// events; the queue handler's settle is the one terminal write. A report for a job
// that is not running — unknown, wrong token, already ended — is refused with a
// typed code and nothing is written.

const STATUS: Record<GenerationReportRejectedError['code'], number> = {
  job_not_found: 404,
  token_invalid: 401,
  job_not_running: 409,
  report_invalid: 422,
};

function bearer(request: Request): string | null {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() || null;
}

function parseReport(body: unknown): GenerationReport {
  const invalid = (): never => {
    throw new GenerationReportRejectedError(
      'report_invalid',
      'The report is not one the job accepts.',
    );
  };
  if (typeof body !== 'object' || body === null) return invalid();
  const record = body as Record<string, unknown>;
  if (record.kind === 'stage' && typeof record.stage === 'string') {
    // Opaque to the job, and stored as reported. An absent or null one is none.
    const { snapshot } = record;
    return {
      kind: 'stage',
      stage: record.stage,
      ...(snapshot === undefined || snapshot === null
        ? {}
        : { snapshot: snapshot as Prisma.InputJsonValue }),
    };
  }
  if (record.kind === 'refused_paths' && Array.isArray(record.paths)) {
    return { kind: 'refused_paths', paths: record.paths as string[] };
  }
  if (record.kind === 'result' && record.outcome === 'succeeded') {
    return {
      kind: 'result',
      outcome: 'succeeded',
      useCase: record.useCase as string,
      commitSha: record.commitSha as string,
      entities: record.entities,
      screens: record.screens,
      hasMultipleDestinations: record.hasMultipleDestinations as boolean,
    };
  }
  if (
    record.kind === 'result' &&
    (record.outcome === 'no_credit' || record.outcome === 'failed') &&
    typeof record.reason === 'string'
  ) {
    return { kind: 'result', outcome: record.outcome, reason: record.reason };
  }
  return invalid();
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  try {
    // The bearer is `<workspaceId>.<secret>`: the workspace to bind comes from it,
    // because the table's policy has a workspace arm only. A forged prefix finds no
    // job in that workspace, or one whose stored hash does not match.
    const token = bearer(request);
    const dot = token?.indexOf('.') ?? -1;
    if (!token || dot < 1) {
      throw new GenerationReportRejectedError('token_invalid', 'The report token is not valid.');
    }
    const workspaceId = token.slice(0, dot);
    const job = await generationJobService.authenticateReport(id, workspaceId, token);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = null;
    }
    const answer = await generationJobService.acceptReport(job, parseReport(body));
    return NextResponse.json(
      { accepted: true, ...answer },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    if (err instanceof GenerationReportRejectedError) {
      return NextResponse.json(
        { code: err.code, error: err.reason },
        { status: STATUS[err.code], headers: { 'Cache-Control': 'no-store' } },
      );
    }
    throw err;
  }
}
