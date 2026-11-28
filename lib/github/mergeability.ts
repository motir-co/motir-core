// THE HOST'S MERGEABILITY, READ ONE WAY (MOTIR-5913, for bug MOTIR-5907).
//
// `GithubPullRequest.mergeableState` is GitHub's answer to *can this merge into its
// base right now?*, stored with the head it was read at. Four readers act on it — the
// merge-candidate predicate (`mergeCandidateHead`), CI promotion (`isPromotable`), the
// mergeability settle that withdraws the question (`settleReading`) and `motir fix`'s
// repair predicate — and they must agree, so the rule lives here once: the first three
// read {@link cannotLandAt} (MOTIR-12356).
//
// ⚠️ A CONFLICT IS `dirty` AT THE MEMBER'S CURRENT HEAD, AND NOTHING ELSE. `null` is
// "not asked / not computed yet" and is never a conflict (the MOTIR-5699 rule for
// `draft`); a reading taken at another head says nothing about the current one.
//
// ⚠️ AND "NOT A CONFLICT" IS NOT "CLEAN" (MOTIR-7063). A reading OWED at the current head
// — a push marked it pending, or the one stored is about an older commit — is not yet
// known, and the CI promotion waits on it (`isMergeabilityOwedAt`). The conflict readers
// above are unchanged by it.
//
// ⚠️ AND THE CURRENT HEAD IS THE PULL REQUEST'S, NOT THE CHECK ROWS' (MOTIR-7005). This
// used to compare the reading against the newest check run's commit, on the assumption
// that a reading could only be OLDER than that (a `synchronize` replaces it). A push that
// produced no CI — every push to a conflicting pull request — made the reading NEWER,
// and the rule inverted: the conflict at the real head was discarded as stale. The head
// is `lib/github/pullRequestHead.ts`'s.

import { pullRequestHead, type PullRequestHeadSlice } from './pullRequestHead';

/** The stored reading, as the readers see it. */
export interface StoredMergeability {
  mergeableState: string | null;
  mergeableStateHeadSha: string | null;
}

/** The host's word for "conflicts with its base". */
export const CONFLICTED_MERGEABLE_STATE = 'dirty';

/**
 * Whether the stored reading says this pull request conflicts AT `headSha`.
 * `headSha` null means the caller does not know the current head; then the reading's
 * own head stands, because a `synchronize` replaces the reading when the head moves.
 */
export function isConflictedAt(pr: StoredMergeability, headSha: string | null): boolean {
  if (pr.mergeableState !== CONFLICTED_MERGEABLE_STATE) return false;
  if (pr.mergeableStateHeadSha === null) return false;
  return headSha === null || headSha === pr.mergeableStateHeadSha;
}

/** {@link isConflictedAt} at the pull request's head ({@link pullRequestHead}). */
export function isConflictedAtCurrentHead(pr: StoredMergeability & PullRequestHeadSlice): boolean {
  return isConflictedAt(pr, pullRequestHead(pr));
}

/**
 * The host's word for "behind a base branch that requires pull requests to be up to
 * date" (Bug MOTIR-10054). GitHub answers `behind` ONLY when the base requires it — a
 * base that does not reads `clean` — so the word itself says the merge is blocked.
 */
export const OUT_OF_DATE_MERGEABLE_STATE = 'behind';

/**
 * Whether the stored reading says this pull request is OUT OF DATE with its base AT
 * `headSha` — the same head rule as {@link isConflictedAt}.
 *
 * ⚠️ OUT OF DATE IS NOT A CONFLICT, and the conflict readers do not see it. The commits
 * combine with the base; they only have to be brought up to date with it — a merge of
 * the base (or GitHub's *Update branch*), after which CI runs again. So it is its own
 * reason wherever it is named (`out_of_date` on To fix), while the readers that decide
 * whether the set can land hold it exactly as they hold a conflict: it is refused when
 * pressed, so it is asked about nobody, and `motir fix` — which merges the base first —
 * is the repair.
 */
export function isOutOfDateAt(pr: StoredMergeability, headSha: string | null): boolean {
  if (pr.mergeableState !== OUT_OF_DATE_MERGEABLE_STATE) return false;
  if (pr.mergeableStateHeadSha === null) return false;
  return headSha === null || headSha === pr.mergeableStateHeadSha;
}

/** {@link isOutOfDateAt} at the pull request's head ({@link pullRequestHead}). */
export function isOutOfDateAtCurrentHead(pr: StoredMergeability & PullRequestHeadSlice): boolean {
  return isOutOfDateAt(pr, pullRequestHead(pr));
}

/** Why the host will refuse to merge a pull request whatever its checks say. */
export type CannotLandReason = 'conflicted' | 'out_of_date';

/**
 * The can't-land reason a stored state WORD names, or null — `dirty` is a conflict,
 * `behind` is out of date, and every other word (a clean answer, `unknown`, `null`) is
 * neither. The head rule is the caller's: {@link cannotLandAt} applies it to a stored row,
 * and the mergeability service applies it to a reading it has just stored at its head.
 */
export function cannotLandReasonOf(mergeableState: string | null): CannotLandReason | null {
  if (mergeableState === CONFLICTED_MERGEABLE_STATE) return 'conflicted';
  if (mergeableState === OUT_OF_DATE_MERGEABLE_STATE) return 'out_of_date';
  return null;
}

/**
 * THE ONE CAN'T-LAND PREDICATE (Bug MOTIR-12356) — why the stored reading says this pull
 * request cannot merge AT `headSha`, or null when it says nothing of the kind. It is
 * {@link isConflictedAt} or {@link isOutOfDateAt}, read once, under their shared head rule.
 *
 * ⚠️ EVERY READER THAT DECIDES WHETHER THE SET CAN LAND READS THIS, NOT ITS HALVES. The
 * merge candidate (`mergeCandidateHead`, which the approve-and-merge raise reads), the CI
 * promotion's hold (`ciPromotion`'s `heldByConflict`) and the mergeability settle
 * (`pullRequestMergeabilityService.settleReading`, by {@link cannotLandReasonOf}) each
 * used to name the states they knew about, and a new can't-land state reached some of them
 * and not the others four times — a draft (MOTIR-5699), a conflict (MOTIR-5907), the head
 * (MOTIR-7005) and out-of-date (MOTIR-12356, which `behind` reached only at the promotion
 * and the press). A state added here reaches all three. To fix keeps its two reasons apart
 * (`repairPredicate`), because the reason is what it names; the readers above only ask
 * whether.
 */
export function cannotLandAt(
  pr: StoredMergeability,
  headSha: string | null,
): CannotLandReason | null {
  if (isConflictedAt(pr, headSha)) return 'conflicted';
  if (isOutOfDateAt(pr, headSha)) return 'out_of_date';
  return null;
}

/** {@link cannotLandAt} at the pull request's head ({@link pullRequestHead}). */
export function cannotLandAtCurrentHead(
  pr: StoredMergeability & PullRequestHeadSlice,
): CannotLandReason | null {
  return cannotLandAt(pr, pullRequestHead(pr));
}

/**
 * The host's own word for "not computed yet" — what a `synchronize` stores at the new
 * head (MOTIR-7063). GitHub answers `mergeable_state: unknown` in exactly that window,
 * and a computed reading always overwrites it.
 */
export const PENDING_MERGEABLE_STATE = 'unknown';

/**
 * Whether the stored reading is STILL OWED at `headSha` — asked about, and not yet
 * answered there (MOTIR-7063).
 *
 * ⚠️ PENDING IS NOT CLEAN, AND IT IS NOT A CONFLICT EITHER. A push used to clear the
 * reading to `null`, and `null` read as "no conflict" — so a head pushed onto a base
 * that had already moved past it went green, was promoted to In Review and asked a
 * person to approve a merge the host would refuse, until the reconcile tick happened
 * to read it. A reading owed at the head is "not yet known": the promotion WAITS on it
 * (`ciPromotion`'s hold), while every reader of {@link isConflictedAt} keeps treating it
 * as no conflict — To fix, the repair claim and the merge candidate do not change.
 *
 * Owed means one of two things:
 *   * a reading was taken at ANOTHER head — the pull request has moved since, and a
 *     reading about the old commit says nothing about this one (a missed `synchronize`
 *     that a host read later corrected lands here);
 *   * the reading at this head is {@link PENDING_MERGEABLE_STATE} — a push marked it, and
 *     the `pull-request/head-moved` re-read has not answered yet.
 *
 * ⚠️ A ROW NOTHING HAS EVER ASKED ABOUT (both columns null) IS NOT OWED. That is a pull
 * request no push has reached since this rule existed, or one on a provider with no merge
 * path to ask (GitLab) — holding it would park the card until a read that, for the
 * second, never comes. The reconcile tick reads the first kind anyway.
 *
 * `headSha` null means the caller does not know the current head; then only the pending
 * marker is owed.
 */
export function isMergeabilityOwedAt(pr: StoredMergeability, headSha: string | null): boolean {
  if (pr.mergeableStateHeadSha === null) return false;
  if (pr.mergeableState === null || pr.mergeableState === PENDING_MERGEABLE_STATE) return true;
  return headSha !== null && headSha !== pr.mergeableStateHeadSha;
}

/** {@link isMergeabilityOwedAt} at the pull request's head ({@link pullRequestHead}). */
export function isMergeabilityOwedAtCurrentHead(
  pr: StoredMergeability & PullRequestHeadSlice,
): boolean {
  return isMergeabilityOwedAt(pr, pullRequestHead(pr));
}

/** The stored reading with the one it replaced at an earlier head (MOTIR-10791). */
export interface MergeabilityHistory extends StoredMergeability {
  previousMergeableState: string | null;
  previousMergeableStateHeadSha: string | null;
}

/** A reading that stopped the merge, about an EARLIER head than the pull request's. */
export interface BlockingReadingBeforeHead {
  /** `conflicted` for `dirty`, `out_of_date` for `behind`. */
  blocked: 'conflicted' | 'out_of_date';
  /** The head the reading was taken at — the head the reason was raised on. */
  headSha: string;
}

/** Whether a reading is the host's ANSWER — neither unread nor `unknown`. */
function isDecidedReading(state: string | null): state is string {
  return state !== null && state !== PENDING_MERGEABLE_STATE;
}

/**
 * The CONFLICT or OUT-OF-DATE reading the pull request's head was pushed to answer — or null
 * when the last decided reading before the head did not block the merge (Bug MOTIR-10791).
 *
 * The last decided reading about an earlier head is the stored one when it is decided and
 * about another commit (no push has replaced it yet, or the push's reading has not been
 * marked), else the carried `previous_*` pair — written when a reading about a new head
 * replaced it (`githubPullRequestRepository.setMergeability` / `markMergeabilityPending`).
 * A reading AT the head is never this; that is {@link isConflictedAtCurrentHead}'s.
 *
 * ⚠️ WHY. A push replaces the reading, so a conflict it answered was gone from the row the
 * moment it landed, and the card's stored To fix answer could be wiped by a quick green
 * check at the new head recorded before anything running there. The carried reading is the
 * durable fact the To fix answer re-raises the conflict from, Fixing, while CI runs. A
 * clean reading between the conflict and the head is carried in its place, so a later push
 * after the conflict was resolved answers nothing.
 */
export function mergeabilityAnsweredByHead(
  pr: MergeabilityHistory & PullRequestHeadSlice,
): BlockingReadingBeforeHead | null {
  const head = pullRequestHead(pr);
  if (head === null) return null;
  const stored =
    isDecidedReading(pr.mergeableState) &&
    pr.mergeableStateHeadSha !== null &&
    pr.mergeableStateHeadSha !== head
      ? { state: pr.mergeableState, headSha: pr.mergeableStateHeadSha }
      : null;
  const reading =
    stored ??
    (pr.previousMergeableStateHeadSha !== null && pr.previousMergeableStateHeadSha !== head
      ? { state: pr.previousMergeableState, headSha: pr.previousMergeableStateHeadSha }
      : null);
  if (reading === null) return null;
  if (reading.state === CONFLICTED_MERGEABLE_STATE) {
    return { blocked: 'conflicted', headSha: reading.headSha };
  }
  if (reading.state === OUT_OF_DATE_MERGEABLE_STATE) {
    return { blocked: 'out_of_date', headSha: reading.headSha };
  }
  return null;
}
