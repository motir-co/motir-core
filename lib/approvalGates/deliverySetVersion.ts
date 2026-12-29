import { pullRequestHead, type PullRequestHeadSlice } from '@/lib/github/pullRequestHead';
import type { WorkItemDeliveryWithChecks } from '@/lib/repositories/workItemDeliveryRepository';

// THE DELIVERY SET'S VERSION — what an approve-and-merge gate names as approved (Story
// MOTIR-4909; ADR docs/decisions/approval-gates.md §8's amendment, decision 2).
//
// ⚠️ ITS OWN MODULE, AND IT IMPORTS NO SERVICE. Three places write or compare this string:
// the handler at decision time, the raise and the head-move withdrawal. The last two run
// inside the CI promotion, which `workItemsService` imports — so a helper living beside the
// handler (which imports `workItemsService` for its status write) would close a cycle at
// module-evaluation time, the one `mergeGates.ts` records for the merge handler.

/**
 * ONE MEMBER's version — `owner/name#number@headSha` — for `headSha` when a caller knows
 * it (a `pull_request` delivery carries it), else the pull request's head
 * (`pullRequestHead`: the stored host head, never an older commit's check rows —
 * MOTIR-7005). Null when neither names a head.
 *
 * ⚠️ IT MOVED HERE FROM THE MERGE HANDLER (MOTIR-5616). It was written for the
 * per-pull-request `pull_request_merge` gate, whose subject was one pull request; that kind
 * is retired and its handler deleted, but the spelling survives it — the approve-and-merge
 * gate names each MEMBER of its delivery set in exactly this form, and the merge entry
 * point compares against it. This module is its right home for the reason stated above: it
 * imports no service, so nothing that needs a member version has to reach a handler for it.
 *
 * ONE function, because several places write or compare it and two spellings would
 * supersede a gate whose head never moved.
 */
export function pullRequestSubjectVersion(
  pr: {
    number: number;
    repo: { owner: string; name: string };
  } & PullRequestHeadSlice,
  headSha?: string,
): string | null {
  const head = headSha ?? pullRequestHead(pr);
  return head ? `${pr.repo.owner}/${pr.repo.name}#${pr.number}@${head}` : null;
}

/** One member of a set, as its version reads it. `gateSet.ts`'s `GateSetMember` is one. */
export interface VersionedMember {
  /** `owner/name#number@headSha`, or null when no head is known. */
  memberVersion: string | null;
  /** Whether the pull request has already merged. Absent reads as not merged. */
  merged?: boolean;
}

/**
 * The set's canonical VERSION: each member as `owner/name#number@headSha`, sorted,
 * comma-joined — the same set always gives the same string, whatever order its rows were
 * read in.
 *
 * Null for an empty set, and null when any member that has NOT merged has no known head: a
 * set version with a hole in it would claim commits nobody can name.
 *
 * ⚠️ A MERGED MEMBER WITH NO KNOWN HEAD IS LEFT OUT (Bug MOTIR-13697). It is settled, so the
 * version claims nothing about it, and a pull request that merged before heads were stored
 * (MOTIR-7005) may never get one: kept as a hole, it stopped its card from ever being asked
 * anything. A merged member whose head IS known stays in, so a member merging does not move
 * the version of a question already asked.
 */
export function deliverySetVersion(members: readonly VersionedMember[]): string | null {
  const versions = members
    .filter((member) => member.memberVersion !== null || member.merged !== true)
    .map((member) => member.memberVersion);
  if (versions.length === 0 || versions.some((version) => version === null)) return null;
  return versions.sort().join(',');
}

/**
 * One delivery row's member version — the merge handler's own spelling, so a member of the
 * set and that pull request's merge gate can never disagree about its head. `headSha` when
 * the caller knows it (a `pull_request` delivery carries it), else the pull request's
 * stored head.
 */
export function deliveryMemberVersion(
  delivery: WorkItemDeliveryWithChecks,
  headSha?: string,
): string | null {
  return pullRequestSubjectVersion(
    {
      number: delivery.pullRequest.number,
      repo: delivery.repo,
      headSha: delivery.pullRequest.headSha,
      checkRuns: delivery.pullRequest.checkRuns,
    },
    headSha,
  );
}

/**
 * {@link deliverySetVersion} over delivery ROWS — the one door every reader of a card's own
 * set goes through, so none can name its members without saying which have merged. `moved`
 * is a head the caller knows for one pull request ahead of its stored row (a `pull_request`
 * delivery carries it).
 */
export function deliveriesVersion(
  deliveries: readonly WorkItemDeliveryWithChecks[],
  moved?: { pullRequestId: string; headSha?: string },
): string | null {
  return deliverySetVersion(
    deliveries.map((delivery) => ({
      memberVersion: deliveryMemberVersion(
        delivery,
        delivery.githubPullRequestId === moved?.pullRequestId ? moved.headSha : undefined,
      ),
      merged: delivery.pullRequest.merged,
    })),
  );
}
