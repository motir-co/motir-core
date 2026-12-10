'use server';

import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth';
import { getActiveProject } from '@/lib/projects';
import { PermissionDeniedError } from '@/lib/projects/errors';
import { CodeGraphResumeRepoNotInProjectError } from '@/lib/codeGraph/errors';
import { AUTHED_LANDING_PATH } from '@/lib/navigation/landing';
import {
  codeGraphFirstIndexResumeService,
  type FirstIndexResumeOutcome,
} from '@/lib/services/codeGraphFirstIndexResumeService';

// The Code page's RESUME (MOTIR-12758 · design/code-context §19). Transport only:
// resolve the session and the active project, call the service, return its outcome.
// The service holds the `repository:manage` gate (§19.5) and re-reads the commit
// itself, so the only thing taken from the client is which row was pressed.

export type ResumeFirstIndexResult =
  | { ok: true }
  | { ok: false; reason: Exclude<FirstIndexResumeOutcome, 'resumed'> | 'forbidden' };

export async function resumeFirstIndexAction(repoRef: string): Promise<ResumeFirstIndexResult> {
  const session = await getSession();
  if (!session) redirect('/sign-in');
  const ctx = await getActiveProject();
  if (!ctx) redirect(AUTHED_LANDING_PATH);

  try {
    const outcome = await codeGraphFirstIndexResumeService.resume(ctx.projectId, repoRef, {
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
    });
    return outcome === 'resumed' ? { ok: true } : { ok: false, reason: outcome };
  } catch (err) {
    if (err instanceof PermissionDeniedError) return { ok: false, reason: 'forbidden' };
    if (err instanceof CodeGraphResumeRepoNotInProjectError) {
      return { ok: false, reason: 'nothing_to_resume' };
    }
    throw err;
  }
}
