/**
 * Did a merge reach the trunk by way of another pull request's branch? (MOTIR-13056)
 *
 * A pull request merged into the head branch of another pull request lands on that
 * branch, not on the repository's default branch, so its own `baseRef` never equals the
 * default branch. When the branch's own pull request later merges onto the trunk, the
 * first merge's code is on the trunk too. A squash merge drops the inner merge commit
 * from the trunk's history, so commit ancestry cannot answer this; the stack of
 * pull-request merges does.
 *
 * Pure, no database: the pill, the delivery-set gate and the status sync all read the
 * answer through {@link reachedTrunk}, and the one writer — `stackedTrunkService` — finds
 * what to stamp with {@link stackedMergesCarriedBy}.
 */

/** The facts {@link reachedTrunk} decides on, for one merged pull request. */
export interface TrunkFacts {
  /** The branch the pull request merged into. Null: never recorded, which is UNKNOWN. */
  baseRef: string | null;
  /** The repository's own default branch. */
  defaultBranch: string;
  /** `github_pull_request.trunk_via_pull_request` — set once a pull request carried this
   *  merge from its base branch onto the trunk. */
  trunkViaPullRequest: number | null;
}

/**
 * Whether a MERGED pull request's code is on the repository's default branch: it merged
 * onto the default branch itself, or a later merge carried it there from the branch it
 * merged into.
 *
 * A null `baseRef` is UNKNOWN, not "reached": it answers false, so a caller that wants to
 * tell the unknown case apart tests the base itself first.
 */
export function reachedTrunk(facts: TrunkFacts): boolean {
  if (facts.baseRef === null) return false;
  return facts.baseRef === facts.defaultBranch || facts.trunkViaPullRequest !== null;
}

/** A pull request, reduced to what the stack walk reads. */
export interface StackedPullRequest {
  number: number;
  headRef: string;
  baseRef: string | null;
  /** When it merged; null where the capture never stamped it. */
  mergedAt: Date | null;
  /** Already carried onto the trunk by an earlier settle. */
  trunkViaPullRequest: number | null;
}

export interface StackWalkOptions {
  /**
   * `live` — the outer pull request is merging NOW, so any merged pull request in the
   * stack merged before it by construction, and a missing `mergedAt` is no reason to
   * doubt it. `settled` — a pull request that merged earlier, read back for a repair:
   * only a pull request whose `mergedAt` is KNOWN to precede the one it is carried by
   * counts, because without it a merge into a branch after that branch had merged would
   * be indistinguishable from one before.
   */
  mode: 'live' | 'settled';
}

/**
 * The merged pull requests carried onto the trunk by the merge of the pull request whose
 * head branch is `outerHeadRef` — those that merged into that branch BEFORE it merged,
 * and, level by level, those that merged into THEIR branches before they did.
 *
 * `outerMergedAt` is the outer merge's own time; null in `live` mode (it is happening).
 * `candidates` are the repository's merged pull requests, and the outer itself is ignored
 * by number. Candidates already carrying a `trunkViaPullRequest` are walked through but
 * not returned, so a second settle writes nothing. A merge into a branch after the branch
 * had merged is never returned: it is stranded, and keeps the pill and the hold.
 */
export function stackedMergesCarriedBy(
  outer: { number: number; headRef: string; mergedAt: Date | null },
  candidates: readonly StackedPullRequest[],
  options: StackWalkOptions,
): StackedPullRequest[] {
  const carried: StackedPullRequest[] = [];
  const visited = new Set<number>([outer.number]);
  const queue: Array<{ headRef: string; mergedAt: Date | null }> = [
    { headRef: outer.headRef, mergedAt: outer.mergedAt },
  ];
  while (queue.length > 0) {
    const level = queue.shift()!;
    for (const pr of candidates) {
      if (visited.has(pr.number) || pr.baseRef !== level.headRef) continue;
      if (!mergedBefore(pr.mergedAt, level.mergedAt, options.mode)) continue;
      visited.add(pr.number);
      if (pr.trunkViaPullRequest === null) carried.push(pr);
      queue.push({ headRef: pr.headRef, mergedAt: pr.mergedAt });
    }
  }
  return carried;
}

function mergedBefore(
  inner: Date | null,
  outer: Date | null,
  mode: StackWalkOptions['mode'],
): boolean {
  if (inner !== null && outer !== null) return inner.getTime() < outer.getTime();
  // A time is missing on one side. Live: the outer merge is now and the inner row is
  // already merged, so the order is known. Settled: it is not, so it is not assumed.
  return mode === 'live';
}
