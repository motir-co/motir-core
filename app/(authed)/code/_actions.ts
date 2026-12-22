'use server';

import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth';
import { getActiveProject } from '@/lib/projects';
import { PermissionDeniedError } from '@/lib/projects/errors';
import {
  CodeGraphResumeRepoNotInProjectError,
  SkippedFoldersRepoNotInProjectError,
} from '@/lib/codeGraph/errors';
import type { FolderNameError } from '@/lib/codeGraph/skippedFolders';
import type { SkippedFoldersViewDTO } from '@/lib/dto/codeContext';
import { codeSkippedFoldersService } from '@/lib/services/codeSkippedFoldersService';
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

// THE SKIPPED FOLDERS OF A REPOSITORY (MOTIR-13140 · design MOTIR-13138, §20). Transport
// only, like Resume: the session and the active project are resolved here, the service
// holds the `repository:manage` gate (§20.5) and the repository is taken from the project's
// own set. What a client sends is a repository NAME and a list of strings, nothing more.

export type LoadSkippedFoldersResult =
  | { ok: true; view: SkippedFoldersViewDTO }
  | { ok: false; reason: 'unavailable' | 'not_registered' };

export type SaveSkippedFoldersResult =
  | { ok: true; folders: string[] }
  | { ok: false; reason: 'forbidden' | 'unavailable' | 'not_registered' }
  | { ok: false; reason: 'invalid'; name: string; error: Exclude<FolderNameError, 'defaultOff'> }
  | { ok: false; reason: 'refused'; detail: string };

async function activeContext() {
  const session = await getSession();
  if (!session) redirect('/sign-in');
  const ctx = await getActiveProject();
  if (!ctx) redirect(AUTHED_LANDING_PATH);
  return { projectId: ctx.projectId, actor: { userId: ctx.userId, workspaceId: ctx.workspaceId } };
}

export async function loadSkippedFoldersAction(repoRef: string): Promise<LoadSkippedFoldersResult> {
  const { projectId, actor } = await activeContext();
  try {
    const outcome = await codeSkippedFoldersService.read(projectId, String(repoRef), actor);
    return outcome.kind === 'ok'
      ? { ok: true, view: outcome.view }
      : { ok: false, reason: outcome.kind };
  } catch (err) {
    if (err instanceof SkippedFoldersRepoNotInProjectError) {
      return { ok: false, reason: 'not_registered' };
    }
    throw err;
  }
}

/** The save's outcome as the result a client reads; shared by the dialog and the row's skip. */
async function settleSave(
  run: () => ReturnType<typeof codeSkippedFoldersService.save>,
): Promise<SaveSkippedFoldersResult> {
  try {
    const outcome = await run();
    if (outcome.kind === 'saved') return { ok: true, folders: outcome.folders };
    if (outcome.kind === 'invalid' || outcome.kind === 'refused') {
      return { ok: false, ...outcome, reason: outcome.kind } as SaveSkippedFoldersResult;
    }
    return { ok: false, reason: outcome.kind };
  } catch (err) {
    if (err instanceof PermissionDeniedError) return { ok: false, reason: 'forbidden' };
    if (err instanceof SkippedFoldersRepoNotInProjectError) {
      return { ok: false, reason: 'not_registered' };
    }
    throw err;
  }
}

export async function saveSkippedFoldersAction(
  repoRef: string,
  folders: string[],
): Promise<SaveSkippedFoldersResult> {
  const { projectId, actor } = await activeContext();
  // A server action's arguments are whatever the client sent.
  if (!Array.isArray(folders) || folders.some((name) => typeof name !== 'string')) {
    return { ok: false, reason: 'invalid', name: '', error: 'empty' };
  }
  return settleSave(() =>
    codeSkippedFoldersService.save(projectId, String(repoRef), folders, actor),
  );
}

export async function skipFolderAction(
  repoRef: string,
  name: string,
): Promise<SaveSkippedFoldersResult> {
  const { projectId, actor } = await activeContext();
  if (typeof name !== 'string') return { ok: false, reason: 'invalid', name: '', error: 'empty' };
  return settleSave(() => codeSkippedFoldersService.skip(projectId, String(repoRef), name, actor));
}
