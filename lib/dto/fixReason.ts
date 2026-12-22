// WHY a card is stuck until something is repaired (Story MOTIR-6588 · MOTIR-6600) —
// `WorkItem.fixReason` and `WorkItem.fixDetail` as they cross the wire.
//
// The Workbench's To fix row draws a reason line and a repair command from these two
// fields alone, so everything the line NAMES is carried here rather than re-read at
// render time: the tab pages and counts like the other tabs, and a row that had to
// open its pull requests to say why it is listed would be a read per row.

import type { ReviewFindingsRefDto } from '@/lib/dto/agentReview';
import type { RunDiedReason } from '@/lib/dto/workItemContinue';

/**
 * The reason, one of five, in PRIORITY order — when several hold, the first is the one
 * to repair first and the one stored (`FIX_REASON_PRIORITY`).
 *
 * - `run_died` — the card's last run DIED and `motir continue` would take it over (or,
 *   with nothing pushed, it has to start over): the continue service's own verdict,
 *   `died` with no refusal, `continue_the_parent` or `no_branch` (MOTIR-6880).
 * - `queue_failed` — the merge queue threw a member out for a reason a code change
 *   could answer, and that exit still stands at its head.
 * - `conflicted` — the host reports a member conflicted with its base at its head.
 * - `out_of_date` — the host reports a member behind a base branch that requires pull
 *   requests to be up to date (`mergeable_state: behind`, Bug MOTIR-10054).
 * - `ci_failed` — a member's own checks are red at its latest commit.
 * - `changes_requested` — a reviewer sent the card back and nothing has changed since:
 *   a `changes_requested` approve-to-merge decision at the members' CURRENT heads, or a
 *   story's acceptance video sent back with Re-run (`fixDetail.gate` says which).
 */
export type WorkItemFixReasonDto =
  | 'run_died'
  | 'queue_failed'
  | 'conflicted'
  | 'out_of_date'
  | 'ci_failed'
  | 'changes_requested';

/**
 * Which command repairs the card — `motir fix <KEY>`, `motir run <KEY>` or
 * `motir continue <continueKey>`. `none` is a dead run that pushed nothing: there is
 * no branch to continue, and the card has to be started over.
 */
export type FixRepairCommandDto = 'fix' | 'run' | 'continue' | 'none';

/** One repository's branch a dead run left — `ContinueBranchDto`, less its pull request. */
export interface FixBranchDto {
  repository: string | null;
  branch: string;
}

/**
 * What the row names for its reason. Every field is present on every detail; the ones
 * a reason does not use are `null`, so a reader never has to ask whether a key exists.
 */
export interface FixDetailDto {
  /**
   * The To fix ENTRY this card belongs to (MOTIR-7589; `design/workbench/design-notes.md`
   * § 34.2): `run:<DispatchRun.id>` for a dead run, `prs:<hash>` for a pull-request set,
   * `card:<WorkItem.id>` for a card alone. Cards sharing it are one entry with ONE
   * repair. `null` on a row stored before the key existed — read as `card:<id>`
   * (`fixGroupKeyOf`).
   */
  groupKey: string | null;
  /**
   * The repair command. Decided by what `motir fix` would CLAIM, not by the reason:
   * the three pull-request reasons, an acceptance Re-run and a card a review sent back
   * (the review agent's refusal or an approve-to-merge Request changes — the `review`
   * repair class, MOTIR-6822; `approval-gates.md` §12.7) are `fix`. A dead run is
   * `continue`, or `none` when it pushed nothing. `run` is no longer derived; it stays in
   * the type for a row stored before §12.7 until its next recompute.
   */
  repair: FixRepairCommandDto;
  /**
   * `ci_failed`: the first failing check at the member's latest commit, by name.
   * `queue_failed`: the check the queue's attempt named, or null when it named none.
   */
  check: string | null;
  /** `queue_failed`: GitHub's own reason (`CI_FAILURE`, `MERGE_CONFLICT`, …). */
  queueReason: string | null;
  /** `conflicted`: the base branch the member conflicts with; null on a row mirrored
   *  before base branches were recorded. */
  base: string | null;
  /** `changes_requested`: who sent it back, as recorded at the decision. */
  reviewerName: string | null;
  /** `changes_requested`: the first non-empty line of the reviewer's note, trimmed and
   *  cut to `FIX_NOTE_PREVIEW_MAX` characters; null when the note is empty. */
  notePreview: string | null;
  /** `changes_requested`: which gate the refusal was on — the approve-to-merge question
   *  a story's acceptance video, or the REVIEW AGENT's review (MOTIR-6819). Null on the
   *  pull-request reasons. */
  gate: 'pull_request_approval' | 'acceptance_result' | 'agent_review' | null;
  /**
   * `changes_requested` on `agent_review` ONLY: the review that sent the card back — the
   * ref the in-place view's read (`app/api/work-items/[id]/review-findings/route.ts`)
   * takes, so the To fix row and banner's *Findings and checklist* opens exactly that
   * review's findings and checklist (MOTIR-11234; `design/workbench/design-notes.md` § 43).
   * A verdict RECORD whenever one holds the send-back — the gate-off record itself, or the
   * record that decided the gate — else the decided `agent_review` gate (a review decided
   * before records existed). Null on every other reason and gate, and on a row stored
   * before the field existed: the surfaces then draw no link, and the next recompute
   * fills it.
   */
  reviewRef: ReviewFindingsRefDto | null;
  /** `run_died`: when the dead run was last heard from, ISO-8601 — the continue view's
   *  `deadRun.lastHeardAt`. */
  lastHeardAt: string | null;
  /** `run_died`: who ran it — the live user row's name, as the continue view names the
   *  dispatcher; null when that account has since been deleted. */
  ranByName: string | null;
  /** `run_died`: the primary repository's branch; null when nothing was pushed. */
  branch: string | null;
  /** `run_died`: every repository's branch, primary first (empty when nothing was
   *  pushed). Null on the other reasons. */
  branches: FixBranchDto[] | null;
  /** `run_died`: whether the dead run left a branch to continue on. */
  pushed: boolean | null;
  /** `run_died`: the card `motir continue` takes — this card's own key, or its PARENT's
   *  when the dead run was a parent run this card was a leg of (so a `continueKey` that
   *  is not the card's own key IS the parent the row and the banner name). */
  continueKey: string | null;
  /** `run_died`: how the run ended (the run-died marker's reason line). */
  diedReason: RunDiedReason | null;
  /** How many of the card's OPEN pull requests the reason affects. */
  affected: number;
  /** How many open pull requests deliver the card — the row says "N of M" when > 1. */
  total: number;
  /**
   * FIXING (Story MOTIR-10305 · MOTIR-10307 · MOTIR-10506): a repair is under way.
   * The reason and every other field are the ones the card would hold without it, kept
   * so the row stays on To fix and names what was wrong; the surface draws the Fixing tag
   * beside it. Set while a `fix` run is ALIVE on the card (a claimed `motir fix`, a hosted
   * or agent repair), and while CI has not decided on an open member and has FAILED on
   * none (MOTIR-13112 · MOTIR-13183). When nothing is red, a running member at a head other than
   * the one {@link FixDetailDto.raisedHeads} recorded for it is also what keeps the card on
   * To fix (after the run closed, or for a push no tracked run made). Always
   * `false` on `run_died`. A row Fixing under a hosted repair still carries the hosted
   * line's data, and the surface decides which line wins.
   */
  fixing: boolean;
  /**
   * FIXING, AND STILL REPAIRABLE (MOTIR-13112): CI is running on one open member while the
   * card still holds a reason `motir fix` would claim it for — a member is conflicted, out of
   * date or thrown out of the merge queue, or a review's refusal stands at this head. The surfaces keep the repair on offer, and must not
   * say the card clears when the running checks pass. Present only when true; absent when
   * nothing is left to repair (the claim refuses `ci_running`) and while a repair is live on the card.
   */
  repairableWhileFixing?: true;
  /**
   * The heads the reason was RAISED on — open pull request id (`GithubPullRequest.id`) to
   * its head sha at the derivation that stored it. What tells a pushed fix from a re-run
   * of the same commit. `null` on `run_died`, and on a row stored before it existed (which
   * therefore never reads Fixing: nothing proves the head moved).
   */
  raisedHeads: Record<string, string> | null;
}

/**
 * Where a stuck card's TAG and BANNER point (MOTIR-7589; `design/work-items/design-notes.md`
 * § _ONE ENTRY PER RUN_): the To fix entry it is one of, when that entry holds more than
 * one card. A card stuck alone carries `null` and keeps today's tag name and banner.
 */
export interface FixGroupPointerDto {
  /** `run` — one dead run's cards; `prs` — the cards one pull-request set delivers. */
  kind: 'run' | 'prs';
  /** The entry's HEAD — the card its one repair runs on. */
  headKey: string;
  /** Whether THIS card is the head: only the head shows a command. */
  isHead: boolean;
  /** The entry's other cards, in its order — the head's banner lists them. */
  carriedKeys: string[];
}
