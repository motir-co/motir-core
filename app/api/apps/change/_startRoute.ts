import { NextResponse } from 'next/server';
import type { DirectChangeStartedDto } from '@/lib/dto/directChangeThread';
import type { ProjectContext } from '@/lib/projects';
import { badRequest, mapDirectChangeError, projectMismatch } from './_errors';

const noStore = { 'Cache-Control': 'private, no-store' };

/**
 * The body and the answer of the two doors that start a change (Story MOTIR-9816 ·
 * MOTIR-13582): a body naming ONE required string and an optional `projectId`, one
 * service call, and its refusals mapped to their statuses. Each route runs its own
 * session gate and resolves the active project before it calls this.
 *
 * The project and workspace come from the active-project context, never the request.
 * `projectId` is what the page holds: when the body carries one it must be the active
 * project, so a page left open on another project answers 404 and starts nothing.
 */
export async function answerChangeStart(
  request: Request,
  ctx: ProjectContext,
  field: string,
  start: (ctx: ProjectContext, value: string) => Promise<DirectChangeStartedDto>,
): Promise<Response> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return badRequest('Invalid JSON body.');
  }
  const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const value = body[field];
  if (typeof value !== 'string' || value === '') {
    return badRequest(`\`${field}\` is required.`);
  }
  const projectId = body.projectId;
  if (projectId !== undefined && projectId !== null) {
    if (typeof projectId !== 'string') return badRequest('`projectId` must be a string.');
    if (projectId !== ctx.projectId) return projectMismatch();
  }

  try {
    return NextResponse.json(await start(ctx, value), { headers: noStore });
  } catch (err) {
    const mapped = mapDirectChangeError(err);
    if (mapped) return mapped;
    throw err;
  }
}
