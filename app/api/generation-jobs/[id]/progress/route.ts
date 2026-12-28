import { NextResponse } from 'next/server';
import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { getActiveProject } from '@/lib/projects';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { projectAccessService } from '@/lib/services/projectAccessService';

function noActiveProject(): Response {
  return NextResponse.json(
    { code: 'NO_ACTIVE_PROJECT', error: 'No active project.' },
    { status: 404 },
  );
}

// GET /api/generation-jobs/<id>/progress (Story MOTIR-8364 · MOTIR-13275) — what one
// generation job has reached, for the signed-in caller's active project. The build page
// polls it.
//
// The project and workspace come from the active-project context, never the request. A
// job another project owns and a job that does not exist answer the same 404, so the
// route never says whether an id exists elsewhere. Keyed on the job alone.
//
// A change-mode job answers the change run reading (`mode: 'change'`, MOTIR-13583): the
// change's own stages, the deploy of its commit and whether the reader may retry. A
// first-build job answers the first build's reading, unchanged.
//
// The browse assert is the route's own gate: the active project already answers only an
// enterable one, and a reader who loses access between the two reads is told the same 404.
//
// NOT rate-limited: it reads the project's own rows and submits no model job.
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) return noActiveProject();
  try {
    await projectAccessService.assertCanBrowse(ctx.projectId, ctx);
  } catch (error) {
    if (error instanceof ProjectNotFoundError) return noActiveProject();
    throw error;
  }

  const { id } = await params;
  const progress = await buildProgressService.readJobRun(id, ctx.projectId, {
    userId: ctx.userId,
    workspaceId: ctx.workspaceId,
  });
  if (!progress) {
    return NextResponse.json(
      { code: 'GENERATION_JOB_NOT_FOUND', error: 'No such generation job.' },
      { status: 404 },
    );
  }
  return NextResponse.json(progress, { headers: { 'Cache-Control': 'private, no-store' } });
}
