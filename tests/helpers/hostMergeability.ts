import { vi } from 'vitest';
import { getGitProvider } from '@/lib/git';
import type { GitProvider } from '@/lib/git/provider';
import { pullRequestMergeabilityService } from '@/lib/services/pullRequestMergeabilityService';
import { adminDb } from './adminDb';

/**
 * The host answers CLEAN at `headSha` for pull request `number` in this workspace, and
 * the `pull-request/head-moved` re-read settles it (MOTIR-7063).
 *
 * A `synchronize` marks the reading pending at the new head, and a green build does not
 * promote — or re-ask about — a head whose reading is still owed. A test that pushes and
 * then expects the next green to ask a person must first let the host say the new head
 * still merges, exactly as production does. The host is the one thing stubbed.
 */
export async function hostAnswersCleanAt(
  workspaceId: string,
  number: number,
  headSha: string,
  /** The repository's name, where the workspace has several with this number. */
  repoName?: string,
): Promise<void> {
  const pr = await adminDb.githubPullRequest.findFirstOrThrow({
    where: { number, repo: { workspaceId, ...(repoName ? { name: repoName } : {}) } },
  });
  const github = getGitProvider('github') as Required<GitProvider>;
  const spy = vi
    .spyOn(github, 'readChangeRequestMergeability')
    .mockResolvedValue({ mergeable: true, mergeableState: 'clean', headSha });
  try {
    await pullRequestMergeabilityService.settleHeadMember(workspaceId, {
      pullRequestId: pr.id,
      number,
    });
  } finally {
    spy.mockRestore();
  }
}

/**
 * The host answers CLEAN for a pull request the test just OPENED at `headSha`
 * (MOTIR-12747), resolving its workspace from the mirror row the `opened` delivery wrote.
 *
 * An `opened` / `reopened` delivery that names its head commit marks the reading pending
 * there and enqueues the same `pull-request/head-moved` re-read a push does, so a test
 * that opens a pull request and then expects its green to promote must first let the
 * host say the new head merges — exactly as production does. For a suite whose open
 * helper does not have the workspace in hand.
 */
export async function hostAnswersCleanOnOpen(
  number: number,
  headSha: string,
  /** The repository's name, where several repositories carry this number. */
  repoName?: string,
): Promise<void> {
  const pr = await adminDb.githubPullRequest.findFirstOrThrow({
    where: { number, ...(repoName ? { repo: { name: repoName } } : {}) },
    select: { repo: { select: { workspaceId: true, name: true } } },
  });
  await hostAnswersCleanAt(pr.repo.workspaceId, number, headSha, pr.repo.name);
}
