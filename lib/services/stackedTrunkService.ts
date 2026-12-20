import type { Prisma } from '@/generated/prisma/client';
import { stackedMergesCarriedBy, type StackWalkOptions } from '@/lib/workItems/trunkReach';
import { githubPullRequestRepository } from '@/lib/repositories/githubPullRequestRepository';

// STACKED MERGES REACH THE TRUNK WITH THE PULL REQUEST THEY WERE STACKED ON (MOTIR-13056).
//
// A pull request merged into another pull request's head branch lands on that branch. Its
// own `base_ref` is never the default branch, so every reader that asks "did this merge reach
// the trunk" said no, for good: the Development row kept "Not on trunk", the delivery-set gate
// kept holding the card, and nothing ever looked again when the branch's own pull request
// merged onto the trunk. This is the one writer of the answer: when a pull request merges onto
// the default branch, the merged pull requests stacked under it (and under those) are stamped
// with its number (`github_pull_request.trunk_via_pull_request`), read through `reachedTrunk()`.
//
// The pure walk is `lib/workItems/trunkReach.ts`. A pull request merged into a branch AFTER that
// branch had already merged is not stacked under anything that is still to merge, so it is not
// returned by the walk and stays stranded (the MOTIR-1873 case).

export const stackedTrunkService = {
  /**
   * Stamp every merged pull request that the merge of `outer` (onto the default branch)
   * carried there, and return their row ids so the caller can re-run their cards' completion
   * decision once its own transaction has committed.
   *
   * Runs inside the caller's workspace-bound transaction. Idempotent: a row already stamped is
   * walked through but not returned, so a second call returns an empty list and writes nothing.
   */
  async settleCarriedBy(
    outer: { repoId: string; number: number; headRef: string; mergedAt: Date | null },
    options: StackWalkOptions,
    tx: Prisma.TransactionClient,
  ): Promise<string[]> {
    const candidates = await githubPullRequestRepository.listMergedStackCandidates(
      outer.repoId,
      tx,
    );
    const carried = stackedMergesCarriedBy(outer, candidates, options);
    if (carried.length === 0) return [];
    const ids = carried.map((pr) => candidates.find((c) => c.number === pr.number)!.id);
    await githubPullRequestRepository.setTrunkViaPullRequest(ids, outer.number, tx);
    return ids;
  },
};
