import { NextResponse } from 'next/server';
import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { BuildControlError, type BuildControlErrorCode } from '@/lib/generationJob/errors';
import { getActiveProject, type ProjectContext } from '@/lib/projects';
import { ProjectAccessDeniedError, ProjectNotFoundError } from '@/lib/projects/errors';
import type { AccessActorContext } from '@/lib/services/projectAccessService';
import { projectAccessService } from '@/lib/services/projectAccessService';

const noStore = { 'Cache-Control': 'private, no-store' };

const refuse = (status: number, body: { code: string; error: string; permission?: string }) =>
  NextResponse.json(body, { status, headers: noStore });

/** Every refusal the job's control raises, and its status, for both doors. */
const CONTROL_STATUS: Readonly<Record<BuildControlErrorCode, number>> = {
  not_permitted: 403,
  job_not_found: 404,
  job_not_running: 409,
  job_not_paused: 409,
  check_in_unavailable: 409,
};

export const badRequest = (error: string): Response => refuse(400, { code: 'BAD_REQUEST', error });

/**
 * The active project of a signed-in caller who may browse it, or the answer that turns them
 * away. A project the caller may not browse answers the same 404 as no project at all, so a
 * 403 from these doors means the missing deploy key and nothing else.
 */
export async function openControl(): Promise<
  { ok: true; ctx: ProjectContext } | { ok: false; response: Response }
> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return { ok: false, response: gate.response };
  const none = () => refuse(404, { code: 'NO_ACTIVE_PROJECT', error: 'No active project.' });
  const ctx = await getActiveProject();
  if (!ctx) return { ok: false, response: none() };
  try {
    await projectAccessService.assertCanBrowse(ctx.projectId, ctx);
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof ProjectAccessDeniedError) {
      return { ok: false, response: none() };
    }
    throw error;
  }
  return { ok: true, ctx };
}

/**
 * Run one control operation on the active project's job and answer whether it was taken:
 * `accepted` says the request is recorded, never what state the job is in. The page reads
 * that from the progress route. Anything the control did not refuse itself is rethrown, so
 * a datastore failure stays a 5xx.
 */
export async function answerControl(
  ctx: ProjectContext,
  params: Promise<{ id: string }>,
  act: (
    target: { generationJobId: string; projectId: string },
    scope: AccessActorContext,
  ) => Promise<void>,
): Promise<Response> {
  const { id } = await params;
  try {
    await act(
      { generationJobId: id, projectId: ctx.projectId },
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
    );
  } catch (error) {
    if (!(error instanceof BuildControlError)) throw error;
    return refuse(CONTROL_STATUS[error.code], {
      code: error.code,
      error: error.reason,
      ...(error.code === 'not_permitted' ? { permission: 'app:deploy' } : {}),
    });
  }
  return NextResponse.json({ accepted: true }, { headers: noStore });
}
