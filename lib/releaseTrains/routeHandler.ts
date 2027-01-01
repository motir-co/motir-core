import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { projectsService } from '@/lib/services/projectsService';
import type { WorkspaceContext } from '@/lib/workspaces/context';
import { releaseTrainErrorResponse } from './errorResponse';

// What the six release-trains handlers share (Story MOTIR-7138 · MOTIR-13853).
//
// ⚠️ THE ORDER IS THE CONTRACT: the project key first, so a project the actor cannot see
// is a 404 and never a 403 that confirms it; then a write's own `assertCanManage`; and
// only then the service, which refuses a project that is not live.

export async function answerReleaseTrains(
  rawKey: string,
  call: (project: { key: string; ctx: WorkspaceContext }, projectId: string) => Promise<Response>,
): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;
  const { ctx } = gate;
  try {
    const project = await projectsService.getByKey(rawKey, ctx);
    return await call({ key: project.identifier, ctx }, project.id);
  } catch (err) {
    const refused = releaseTrainErrorResponse(err);
    if (refused) return refused;
    throw err;
  }
}

/** The request's JSON object, or the 400 for a body that is not one. Its fields are the service's. */
export async function readJsonObject(
  req: Request,
): Promise<{ ok: true; body: object } | { ok: false; response: NextResponse }> {
  const body: unknown = await req.json().catch(() => null);
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) return { ok: true, body };
  return {
    ok: false,
    response: NextResponse.json(
      { error: 'Expected a JSON object.', code: 'BAD_REQUEST' },
      { status: 400 },
    ),
  };
}
