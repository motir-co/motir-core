import { isMotirAiConfigured } from '@/lib/ai/availability';
import {
  MotirAiBadRequestError,
  MotirAiCodeGraphRefusedError,
  MotirAiError,
} from '@/lib/ai/errors';
import {
  readCodeGraphSkippedFolders,
  saveCodeGraphSkippedFolders,
  type CodeGraphSkippedFolders,
} from '@/lib/ai/motirAiClient';
import { SkippedFoldersRepoNotInProjectError } from '@/lib/codeGraph/errors';
import { folderListError, type FolderNameError } from '@/lib/codeGraph/skippedFolders';
import type { SkippedFoldersViewDTO } from '@/lib/dto/codeContext';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { projectAccessService, type AccessActorContext } from '@/lib/services/projectAccessService';
import { withWorkspaceContext } from '@/lib/workspaces/context';

// WHICH FOLDERS PRECISE READING SKIPS — the read and the change of one repository's
// list (MOTIR-13140 · design MOTIR-13138, design/code-context §20).
//
// motir-core holds no code-graph credential: motir-ai's `/v1/code-graph/skipped-folders`
// routes (MOTIR-13185) are the only door, and each call there is scoped to ONE
// repository by `coreOrganizationId` + `repoRef`. The repository is resolved from the
// PROJECT'S OWN set, so a repository outside it can be neither read nor changed.
//
// ⚠️ THE GATE IS `repository:manage` (§20.5), the key behind Settings → Project →
// Repositories, Resume and the upload credentials. It is checked HERE, before anything
// is sent: the motir-ai routes carry no reader identity, and hiding the buttons is a
// courtesy, not the guard. Reading needs no more than being able to open the page.

/** The Codebase dialog's read (a slow motir-ai costs the dialog its list, not the page). */
export const SKIPPED_FOLDERS_READ_TIMEOUT_MS = 8_000;

export type SkippedFoldersReadOutcome =
  | { kind: 'ok'; view: SkippedFoldersViewDTO }
  /** motir-ai or the code graph could not be asked, or answered something unreadable. */
  | { kind: 'unavailable' }
  /** The code graph holds no registered repository for this one: nothing to list. */
  | { kind: 'not_registered' };

export type SkippedFoldersSaveOutcome =
  | { kind: 'saved'; folders: string[] }
  /** The list breaks a rule of a name (§20.8); nothing was sent. */
  | { kind: 'invalid'; name: string; error: Exclude<FolderNameError, 'defaultOff'> }
  /** The code graph refused a name; `detail` is its own message, verbatim. */
  | { kind: 'refused'; detail: string }
  | { kind: 'not_registered' }
  | { kind: 'unavailable' };

/** The repository's organisation, from the project's own set; throws outside it. */
async function organizationOf(
  projectId: string,
  repoRef: string,
  ctx: AccessActorContext,
): Promise<string> {
  const rows = await withWorkspaceContext(
    { userId: ctx.userId, workspaceId: ctx.workspaceId },
    (tx) => projectRepoRepository.listByProject(projectId, ctx.workspaceId, tx),
  );
  const repo = rows
    .map((row) => row.githubRepo)
    .find((r) => r !== null && `${r.owner}/${r.name}` === repoRef);
  if (!repo) throw new SkippedFoldersRepoNotInProjectError(repoRef);
  return repo.organizationId;
}

function viewOf(answer: CodeGraphSkippedFolders, canManage: boolean): SkippedFoldersViewDTO {
  const commit = answer.latestCommit;
  return {
    defaults: answer.defaultFolders,
    folders: answer.folders,
    changed: answer.changed,
    latestCommit:
      commit === null
        ? null
        : {
            sha: commit.commitSha,
            skipped: commit.skipped.map(({ root, folder }) => ({ root, folder })),
            read: commit.projects.map(({ projectRoot, indexer }) => ({
              root: projectRoot,
              indexer,
            })),
          },
    canManage,
  };
}

/** A motir-ai failure as the outcome the dialog draws; anything else is a defect and throws. */
function failureOutcome(err: unknown): { kind: 'not_registered' | 'unavailable' } {
  if (err instanceof MotirAiCodeGraphRefusedError) return { kind: 'not_registered' };
  if (err instanceof MotirAiError) return { kind: 'unavailable' };
  throw err;
}

export const codeSkippedFoldersService = {
  /**
   * `repoRef`'s list, the default list and the latest commit's skips, for the project
   * the caller is on. Throws `SkippedFoldersRepoNotInProjectError` for a repository
   * outside the project's set.
   */
  async read(
    projectId: string,
    repoRef: string,
    ctx: AccessActorContext,
  ): Promise<SkippedFoldersReadOutcome> {
    const [organizationId, held] = await Promise.all([
      organizationOf(projectId, repoRef, ctx),
      projectAccessService.getPermissions(projectId, ctx),
    ]);
    if (!isMotirAiConfigured()) return { kind: 'unavailable' };
    try {
      const answer = await readCodeGraphSkippedFolders({
        coreOrganizationId: organizationId,
        repoRef,
        timeoutMs: SKIPPED_FOLDERS_READ_TIMEOUT_MS,
      });
      return { kind: 'ok', view: viewOf(answer, held.has('repository:manage')) };
    } catch (err) {
      return failureOutcome(err);
    }
  },

  /**
   * REPLACE `repoRef`'s list with `folders`; takes effect from the next push. Throws
   * `PermissionDeniedError` without `repository:manage` — checked first, before the
   * repository is resolved or anything is sent.
   */
  async save(
    projectId: string,
    repoRef: string,
    folders: string[],
    ctx: AccessActorContext,
  ): Promise<SkippedFoldersSaveOutcome> {
    await projectAccessService.assertPermission(projectId, ctx, 'repository:manage');
    const organizationId = await organizationOf(projectId, repoRef, ctx);
    const broken = folderListError(folders);
    if (broken) return { kind: 'invalid', ...broken };
    if (!isMotirAiConfigured()) return { kind: 'unavailable' };
    try {
      const answer = await saveCodeGraphSkippedFolders({
        coreOrganizationId: organizationId,
        repoRef,
        folders,
      });
      return { kind: 'saved', folders: answer.folders };
    } catch (err) {
      // 400: the code graph's own rule on a name. Anything else 4xx is not a name's.
      if (err instanceof MotirAiBadRequestError && !(err instanceof MotirAiCodeGraphRefusedError)) {
        if (err.httpStatus === 400) return { kind: 'refused', detail: err.detail };
      }
      return failureOutcome(err);
    }
  },

  /**
   * Add ONE name to the list in force — the row's "Skip “{name}”" on a failed run
   * (§20.6 panel 6b). The list is read first so the save carries every name already
   * there; a name already in force is a save of the same list.
   */
  async skip(
    projectId: string,
    repoRef: string,
    name: string,
    ctx: AccessActorContext,
  ): Promise<SkippedFoldersSaveOutcome> {
    await projectAccessService.assertPermission(projectId, ctx, 'repository:manage');
    const organizationId = await organizationOf(projectId, repoRef, ctx);
    if (!isMotirAiConfigured()) return { kind: 'unavailable' };
    let current: CodeGraphSkippedFolders;
    try {
      current = await readCodeGraphSkippedFolders({
        coreOrganizationId: organizationId,
        repoRef,
        timeoutMs: SKIPPED_FOLDERS_READ_TIMEOUT_MS,
      });
    } catch (err) {
      return failureOutcome(err);
    }
    const next = current.folders.includes(name) ? current.folders : [...current.folders, name];
    return codeSkippedFoldersService.save(projectId, repoRef, next, ctx);
  },
};
