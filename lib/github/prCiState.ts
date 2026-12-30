// Per-PR CI state for the work-item Development surface (Story 7.10 ·
// MOTIR-1579), derived from a PR's recorded check rows. Distinct from the
// work item's aggregate `ciState` (MOTIR-894): that signal is denormalized,
// terminal-only (passing | failing), and flipped by the webhook; THIS one is
// computed at read time per PR and includes the non-terminal 'running' (from
// the pending rows the webhook records since MOTIR-1579).
//
// The derivation window is the PR's LATEST recorded commit sha — the sha whose
// EARLIEST check row is the newest. `createdAt` (not `updatedAt`) orders shas by
// first sighting: a re-run on an OLD sha refreshes that row's `updatedAt`, and a
// check the old sha reports for the first time after a push adds a NEW row to
// it, and neither outranks a newer push's rows.
//
// ⚠️ AND WITHIN THAT SHA, ONLY THE RUNS THAT HAVE NOT BEEN REPLACED
// (MOTIR-3209). Two workflow runs at one commit is ordinary — `cancel-in-progress`
// makes it so — and the cancelled one's rows must not decide anything. That rule
// is `liveCheckRows`, and it is SHARED with the feedback comment's own
// derivation deliberately: two opinions about one commit is what MOTIR-2946
// removed.

import { heldCancelledRuns, liveCheckRows, type SuiteScopedCheckRow } from './checkSuites';

/**
 * The three CI verdicts, as a tuple (MOTIR-5470).
 *
 * ONE source for the value set, so the derivation, the card's stored column and
 * the *Checks* filter field's whitelist cannot drift apart — a filter offering a
 * value the fold never writes, or missing one it does, is a filter that silently
 * returns nothing. Ordered worst-first, which is both the fold's own precedence
 * (`foldCardCiState`) and the order the filter's value editor offers them in.
 */
export const CI_STATES = ['failing', 'running', 'passing'] as const;

export type PrCiState = (typeof CI_STATES)[number] | null;

export interface PrCheckRunSlice extends SuiteScopedCheckRow {
  commitSha: string;
  conclusion: string;
  createdAt: Date;
}

/**
 * Precedence at the latest sha: any `failure` → 'failing'; else any `pending`
 * → 'running'; else any `success` → 'passing'. No rows at all — or none of
 * the three known conclusions — → null (absence of CI is NOT a state; the
 * surface renders no CI pill).
 *
 * A run cancelled before its first check that nothing replaced (MOTIR-13770) is
 * neither a failure nor a pass. It reads 'running', the value every reader already
 * takes as "CI has not decided": it withholds the promotion and the approve gate,
 * and starts no repair and no auto-fix. The feedback comment says what it waits for.
 */
export function derivePrCiState(checkRuns: PrCheckRunSlice[]): PrCiState {
  return foldHeadCheckRows(liveRowsAtLatestSha(checkRuns));
}

/**
 * The precedence above, over rows the caller has ALREADY narrowed to one commit's
 * live runs. Split out (MOTIR-7005) so `lib/github/pullRequestHead.ts` can fold the
 * rows at the pull request's STORED head with the same precedence, rather than
 * re-stating it.
 */
export function foldHeadCheckRows(atHead: readonly PrCheckRunSlice[]): PrCiState {
  if (atHead.length === 0) return null;
  const held = new Set(heldCancelledRuns(atHead));
  if (atHead.some((r) => r.conclusion === 'failure' && !held.has(r))) return 'failing';
  if (held.size > 0) return 'running';
  if (atHead.some((r) => r.conclusion === 'pending')) return 'running';
  if (atHead.some((r) => r.conclusion === 'success')) return 'passing';
  return null;
}

/**
 * The rows this derivation actually reads: the LATEST recorded sha's rows, minus
 * every run a later run replaced.
 *
 * Extracted from `derivePrCiState` (MOTIR-4199) rather than re-derived beside
 * it, because the check-set reconcile has to name the SAME window this verdict
 * is formed over — a reconcile that filled in a different sha's set would leave
 * the two disagreeing about which commit is being judged, which is the class of
 * defect `liveCheckRows`' header says was removed. Empty when there are no rows
 * at all.
 */
export function liveRowsAtLatestSha<T extends PrCheckRunSlice>(checkRuns: T[]): T[] {
  if (checkRuns.length === 0) return [];
  // ⚠️ A SHA's FIRST SIGHTING is its EARLIEST row, not any row (MOTIR-5604). Picking the
  // newest row outright let a check name an OLD commit had not reported yet — inserted
  // after the push — make that commit the head again, and the approve-to-merge gate's
  // raise and withdrawal both read their head from here: the fresh gate was superseded
  // and a new one raised over the commit the push replaced.
  const firstSeen = new Map<string, Date>();
  for (const row of checkRuns) {
    const seen = firstSeen.get(row.commitSha);
    if (!seen || row.createdAt < seen) firstSeen.set(row.commitSha, row.createdAt);
  }
  let head: string | null = null;
  for (const [sha, seen] of firstSeen) {
    if (head === null || seen > firstSeen.get(head)!) head = sha;
  }
  return liveCheckRows(checkRuns.filter((r) => r.commitSha === head));
}
