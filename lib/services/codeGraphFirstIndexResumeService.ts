import { isMotirAiConfigured } from '@/lib/ai/availability';
import {
  MotirAiError,
  MotirAiFirstIndexResumeRefusedError,
  MotirAiJobNotFoundError,
} from '@/lib/ai/errors';
import { readCodeGraphIndexStatus, resumeCodeGraphFirstIndex } from '@/lib/ai/motirAiClient';
import { CodeGraphResumeRepoNotInProjectError } from '@/lib/codeGraph/errors';
import { codeGraphHandoffSourceUrl } from '@/lib/codeGraph/sourceDoor';
import { enqueueCodeGraphIndex } from '@/lib/github/indexEnqueue';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { codeGraphIndexService, type IndexRepoInput } from '@/lib/services/codeGraphIndexService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { projectAccessService, type AccessActorContext } from '@/lib/services/projectAccessService';
import { withWorkspaceContext } from '@/lib/workspaces/context';

// RESUME A FAILED FIRST INDEX (MOTIR-12758 · design MOTIR-12757, design/code-context
// §19) — the Code page's one row control.
//
// motir-codegraph keeps a failed first index's finished stages (its MOTIR-12754), so
// a resume starts at the stage that failed instead of downloading and parsing the
// whole repository again. motir-ai's `POST /v1/code-graph/first-index/resume`
// (MOTIR-12756) makes the one call; this service gates it, mints the source it may
// need and then starts motir-core's own watch of the resumed commit.
//
// ⚠️ THE GATE IS `repository:manage` (permission inventory R21), the key behind
// Settings → Project → Repositories (§19.5). The page hides the button from anyone
// without it; this check is the guard, and it runs before anything is read.
//
// ⚠️ THE COMMIT IS THE SERVICE'S, NEVER THE CALLER'S. The status is re-read here and
// the source minted at ITS failed `firstIndex.commit`: a page that is minutes old
// cannot aim a resume at another commit.
//
// ⚠️ THEN A WATCH, NOT A HANDOFF. motir-core's index run for that commit already
// settled `failed`, so nothing would stamp the graph when the resume publishes it,
// and the chip would read `never` for ever. A `system.code-graph-index` run carrying
// `resume` claims the repository (the chip reads `indexing`) and waits for the
// resumed commit exactly as a first index's own run waits for its handoff, without
// handing the head off again — which would start the index over.

/** What a resume came to, as the row says it (§19.4). */
export type FirstIndexResumeOutcome =
  /** motir-ai queued the remaining stages. */
  | 'resumed'
  /** The first index is queued or running already. */
  | 'already_running'
  /** No failed first index to resume: it finished, was never started, or the
   *  repository is not the code graph's. */
  | 'nothing_to_resume'
  /** motir-ai, motir-codegraph or the repository's host could not be asked. */
  | 'unavailable';

/** The repository's index input, from the project's own row and the organisation's grant. */
async function indexInputFor(
  projectId: string,
  repoRef: string,
  ctx: AccessActorContext,
): Promise<{ input: IndexRepoInput; organizationId: string } | null> {
  const rows = await withWorkspaceContext(
    { userId: ctx.userId, workspaceId: ctx.workspaceId },
    (tx) => projectRepoRepository.listByProject(projectId, ctx.workspaceId, tx),
  );
  const repo = rows
    .map((row) => row.githubRepo)
    .find((r) => r !== null && `${r.owner}/${r.name}` === repoRef);
  if (!repo) throw new CodeGraphResumeRepoNotInProjectError(repoRef);
  const target = await githubInstallationService.resolveOrganizationIndexTarget({
    userId: ctx.userId,
    workspaceId: ctx.workspaceId,
    organizationId: repo.organizationId,
    repoRef,
  });
  // A repository the organisation's grant no longer covers has nothing to resume.
  if (!target) return null;
  return {
    organizationId: repo.organizationId,
    input: {
      installationId: target.installationRef,
      workspaceId: ctx.workspaceId,
      repoOwner: target.repoOwner,
      repoName: target.repoName,
      defaultBranch: target.defaultBranch,
    },
  };
}

/** motir-ai's answer to the resume call, as an outcome. */
async function callResume(
  organizationId: string,
  repoRef: string,
  sourceUrl: string,
): Promise<FirstIndexResumeOutcome> {
  try {
    await resumeCodeGraphFirstIndex({ coreOrganizationId: organizationId, repoRef, sourceUrl });
    return 'resumed';
  } catch (err) {
    if (err instanceof MotirAiFirstIndexResumeRefusedError) return err.problemCode;
    // 404 `not_found`: motir-ai holds no mapping for the repository — no first
    // index of its to resume.
    if (err instanceof MotirAiJobNotFoundError) return 'nothing_to_resume';
    if (err instanceof MotirAiError) return 'unavailable';
    throw err;
  }
}

export const codeGraphFirstIndexResumeService = {
  /**
   * Resume `repoRef`'s failed first index, in the project the caller is on. Throws
   * `PermissionDeniedError` without `repository:manage`, and
   * `CodeGraphResumeRepoNotInProjectError` for a repository outside the project's
   * set; every other answer is an outcome.
   */
  async resume(
    projectId: string,
    repoRef: string,
    ctx: AccessActorContext,
  ): Promise<FirstIndexResumeOutcome> {
    await projectAccessService.assertPermission(projectId, ctx, 'repository:manage');
    if (!isMotirAiConfigured()) return 'unavailable';
    const resolved = await indexInputFor(projectId, repoRef, ctx);
    if (!resolved) return 'nothing_to_resume';
    const { input, organizationId } = resolved;
    const target = await codeGraphIndexService.resolveIndexTarget(input);
    if (!target.indexed) return 'nothing_to_resume';

    let commit: string;
    try {
      const status = await readCodeGraphIndexStatus({
        coreOrganizationId: organizationId,
        repoRef,
      });
      if (status.firstIndex?.state === 'running') return 'already_running';
      if (status.firstIndex?.state !== 'failed') return 'nothing_to_resume';
      commit = status.firstIndex.commit;
    } catch (err) {
      if (err instanceof MotirAiError) return 'unavailable';
      throw err;
    }

    let sourceUrl: string;
    try {
      sourceUrl = await codeGraphHandoffSourceUrl({
        provider: target.providerId,
        installationId: input.installationId,
        owner: input.repoOwner,
        name: input.repoName,
        commit,
      });
    } catch (err) {
      // The host could not serve the commit now (a lost grant, an outage). The
      // index cannot resume without it, and a retry is the person's remedy.
      console.warn('[codeGraphFirstIndexResume] the source could not be minted:', repoRef, err);
      return 'unavailable';
    }

    const outcome = await callResume(organizationId, repoRef, sourceUrl);
    if (outcome !== 'resumed') return outcome;

    // Best effort, like every index enqueue: the resume is queued whatever happens
    // here, and only the chip's `indexing` and the graph's stamp wait on the watch.
    try {
      await enqueueCodeGraphIndex({
        ...input,
        resume: { commitSha: commit, resumedAt: new Date().toISOString() },
      });
    } catch (err) {
      console.error('[codeGraphFirstIndexResume] the resume watch was not enqueued:', repoRef, err);
    }
    return 'resumed';
  },
};
