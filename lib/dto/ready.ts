// DTOs for the Ready-set surface (Story 7.0 — the AI dispatch surface). These
// define EXACTLY what crosses the HTTP / Server-Action boundary for `GET
// /api/ready` (the page + browse consumer) and `POST /api/ready/next` (the BYOK
// `motir run` agent consumer). No Prisma model leaks; the service returns
// these, never raw Prisma rows — the established DTO convention (see
// `lib/dto/workItems.ts`).
//
// Two shapes, one split decision (Subtask 7.0.3). A list of 50 rows on the page
// must NOT ship 50 Markdown bodies down the wire; the page renders only an
// excerpt (`ReadyItemDto.descriptionExcerpt`). The dispatch surface, conversely,
// needs the FULL `descriptionMd` + `contextRefs` + the resolved blocker keys —
// that is the payload the agent stuffs into its prompt
// (`ReadyItemDispatchDto`). One DTO that carried everything would either
// over-fetch for the page or under-serve the agent.
//
// Wire-safe scalar choices mirror `lib/dto/workItems.ts`: enums are the
// DTO-local string-literal unions (so this module stays Prisma-free); the
// mapper owns any Prisma→wire conversion.

import type { CardReleaseDto } from '@/lib/dto/releases';
import type {
  ExecutorDto,
  WorkItemDifficultyDto,
  WorkItemObsolescenceDto,
  WorkItemKindDto,
  WorkItemPriorityDto,
  WorkItemTypeDto,
} from './workItems';

/**
 * NAMING — `key` is the `PROD-<n>` IDENTIFIER string, not the numeric sequence.
 *
 * The core work-item DTOs (`WorkItemSummaryDto` etc.) carry BOTH `key: number`
 * (the per-project sequence) and `identifier: string` (the `PROD-<n>` display
 * string). The Ready surface is the AGENT contract: the agent only ever wants
 * the dispatchable `PROD-<n>` string — it builds `motir run PROD-7`, it reads
 * `blockerKeys: ["PROD-3"]`. So this DTO collapses to a single `key: string`
 * holding the identifier, and uses "key" consistently for every such field
 * (`key`, `blockerKeys`, `parentKey`). This is the vocabulary Story 7.0's prose
 * + verification recipe already use ("resolved `dependsOn` keys", "PROD-<n>").
 * A deliberate, internally-consistent surface choice — not the core DTOs'
 * numeric `key`.
 */
export interface ReadyItemDto {
  /** The card's release, or null for none (MOTIR-13919). Absent when the read did not ask for
   *  it, and for a Visitor. */
  release?: CardReleaseDto | null;
  id: string;
  /** The `PROD-<n>` identifier (NOT the numeric key — see the interface doc). */
  key: string;
  kind: WorkItemKindDto;
  title: string;
  priority: WorkItemPriorityDto;
  /**
   * The work item's status: its raw workflow status `key` plus the `category`
   * that key maps to in the project's workflow (`todo` | `in_progress` |
   * `done`). A ready item is by definition non-terminal, so `category` is never
   * `done`; it is still carried so a row renders the same status pill /
   * grouping the rest of the app uses.
   */
  status: { key: string; category: string };
  assignee: { id: string; name: string; avatarUrl: string | null } | null;
  /** First ~200 chars of the description, Markdown stripped to plain text. */
  descriptionExcerpt: string | null;
  /**
   * The single session branch this item's blockers are integrated on, or `null`
   * when it is ready from the trunk (Story 11.5 · Subtask 11.5.24 — MOTIR-2400).
   *
   * A QUALIFIER on the readiness this row already asserts: ready *from `main`*
   * and ready *on top of unmerged work* are materially different answers, and a
   * consumer that acts on "ready" without knowing which one it has will open a
   * pull request against a base that does not exist yet.
   *
   * Distinct from `ReadyItemDispatchDto.sessionBranch`, which is the same value
   * addressed as "the branch to work on". Here it is a fact about the item's
   * dependencies, which is why it reads as `inherited`.
   */
  inheritedSessionBranch: string | null;
  /**
   * The work item's NATURE (Story 2.7) — `code` / `design` / `manual` / … or
   * `null` on a container kind (epic/story) or an untyped leaf. Drives the
   * row's `WorkItemTypeChip` (the chip is OMITTED when null) and, together with
   * {@link ReadyItemDto.executor}, the manual-row variant (8.8.5 / 8.8.10).
   */
  type: WorkItemTypeDto | null;
  /**
   * WHO executes the work (Story 2.7) — `coding_agent` | `human` | `null`. A
   * `human` (or `type: 'manual'`) row is NOT agent-runnable, so the list swaps
   * its `motir run` copy affordance for a *Show instruction* button — see
   * {@link isManualReadyItem}.
   */
  executor: ExecutorDto | null;
  /**
   * How HARD the work is to reason about (Story MOTIR-6016) — `low` | `medium` |
   * `high` | `null`. Carried on the row a CLI reads before dispatch so the agent
   * that claims it can know it without a second read.
   */
  difficulty: WorkItemDifficultyDto | null;
  /**
   * The OBSOLESCENCE mark (Story MOTIR-6574 · MOTIR-6581) — `outdated` |
   * `deprecated` | `null`. Carried on the row a CLI reads before dispatch so an
   * agent about to build on a card learns it no longer describes the code
   * without a second read. It does NOT gate readiness — a marked card stays in
   * the set exactly where it would be unmarked.
   */
  obsolescence: WorkItemObsolescenceDto | null;
  /** Why the card is marked, in Markdown — `null` when there is no note. */
  obsolescenceNoteMd: string | null;
  /**
   * The RUNNABLE CONTAINER this row is grouped under in a ready LANE (Story
   * MOTIR-6829) — its parent when that parent is a `story` / `task` / `bug`
   * whose every child is childless, else `null`. Carries what the group's
   * header renders (its assignee and "{readyLeafCount} of {childCount} ready",
   * `readyLeafCount` counting the group's rows in THIS read). PRESENT only on a
   * lane read (`listReadyLeaves` / `listReadyBugs`); the flat `listReady` omits
   * the key, so its payload is unchanged.
   */
  container?: ReadyContainerDto | null;
  /**
   * The full Markdown instruction body — populated ONLY for a MANUAL row (the
   * source the *Show instruction* modal renders; 8.8.5 / 8.8.10) and `null` for
   * an agent-runnable row, so the list payload stays lean (the 7.0.3 split
   * decision: a 50-row page never ships 50 bodies; only the few human-task rows
   * carry one). The dispatch DTO below OVERRIDES this with the full body for
   * every item — the agent always needs it.
   */
  descriptionMd: string | null;
}

/**
 * The runnable container a lane row is grouped under — enough to render the
 * group's header and to build `motir run <KEY>` for it, and nothing more.
 */
export interface ReadyContainerRefDto {
  id: string;
  /** The `PROD-<n>` identifier, as on {@link ReadyItemDto.key}. */
  key: string;
  kind: WorkItemKindDto;
  title: string;
  priority: WorkItemPriorityDto;
}

/**
 * One row of the CONTAINERS lane (Story MOTIR-6829): a non-bug runnable
 * container holding at least one ready leaf — the unit `motir run <KEY>` runs
 * as a parent run. `readyLeafCount` counts its rows in the leaves lane;
 * `childCount` counts every live child, ready or not, so a surface can say
 * "{ready} of {children} ready".
 */
export interface ReadyContainerDto extends ReadyContainerRefDto {
  /** The card's release, or null for none (MOTIR-13919). Absent when the read did not ask for
   *  it, and for a Visitor. */
  release?: CardReleaseDto | null;
  assignee: ReadyItemDto['assignee'];
  readyLeafCount: number;
  childCount: number;
}

/** How many rows each lane holds — the `/ready` header's count chips. */
export interface ReadyLaneCountsDto {
  leaves: number;
  containers: number;
  bugs: number;
  /** Always `false`: the walk is exact (bounded by tree depth), as `countReady`'s is. */
  hasMore: boolean;
}

/**
 * A ready row is MANUAL — human work a coding agent can't run (`executor:
 * 'human'`, or `type: 'manual'`) — so the list shows a *Show instruction*
 * button + instruction modal instead of the `motir run` copy affordance
 * (8.8.5 / 8.8.10). The mapper uses this to decide whether to ship
 * `descriptionMd`; the row uses it to pick the variant — ONE predicate, so the
 * payload decision and the render decision can never drift.
 */
export function isManualReadyItem(item: {
  type: WorkItemTypeDto | null;
  executor: ExecutorDto | null;
}): boolean {
  return item.executor === 'human' || item.type === 'manual';
}

/**
 * A `decision` card an AGENT runs — the one agent-runnable type that must ship on
 * a pull request of its OWN, never on a session branch (MOTIR-6094).
 *
 * ⚠️ BECAUSE ITS APPROVAL IS ALSO A MERGE. The decision gate raises over the
 * card's delivery set, and approving it authorises the merge of every pull
 * request that set holds (`approval-gates.md` §8's FIFTH AMENDMENT, clause 5 —
 * `resolveGateSet`'s carry). On a session branch the only pull request to link
 * is the SESSION one, which carries every other card of the run, so one press
 * meant to answer "is this decision right?" would merge code nobody reviewed.
 *
 * A `human` decision card is manual ({@link isManualReadyItem}) and never
 * dispatched, so it is excluded here.
 */
export function isAgentDecisionItem(item: {
  type: WorkItemTypeDto | null;
  executor: ExecutorDto | null;
}): boolean {
  return item.type === 'decision' && !isManualReadyItem(item);
}

/**
 * The dispatch payload (`POST /api/ready/next`) — `ReadyItemDto` PLUS everything
 * a coding agent needs to actually run the item: the full Markdown body, the
 * context-file references, the resolved keys of the (now-terminal) blockers that
 * had to land first, the parent key, and the ready-to-paste run command.
 */
export interface ReadyItemDispatchDto extends ReadyItemDto {
  // `descriptionMd` is inherited from `ReadyItemDto`; the dispatch mapper
  // overrides the base's manual-only value with the FULL body for every item.
  /**
   * File paths the agent should read before executing.
   *
   * ⚠️ NOT YET A PERSISTED FIELD. Story 7.0.3's card asserts "Subtask 2.1.5
   * added `contextRefs: string[]` to the schema" — that is FALSE; no such
   * column exists on `work_item` (verified against `prisma/schema.prisma`).
   * The DTO contract is defined here forward-compatibly (so 7.0.5 + consumers
   * can type against it), and the mapper takes `contextRefs` as a pure input
   * rather than reading a non-existent row field. The schema column is its own
   * prerequisite subtask — logged as a finding and wired as a dep of 7.0.5
   * (which is the first subtask that needs REAL values here). Until it lands,
   * the source supplies `[]`.
   */
  contextRefs: string[];
  /** Resolved `PROD-<n>` keys of the items that USED to block this one (all
   *  now terminal). Empty when the item never had blockers. */
  blockerKeys: string[];
  /** The story/task/bug parent's `PROD-<n>` key, or null for a top-level item. */
  parentKey: string | null;
  /** `motir run <key>` — built server-side so the page's "Copy" affordance and
   *  the CLI agree on the exact string. Always matches `^motir run PROD-\d+$`. */
  runCommand: string;
  /**
   * The INHERITED session branch (Subtask 7.8.11) — the single integration
   * branch this item's integrated-awaiting-review deps live on, or `null` when
   * the item has no integrated dep (all blockers merged-to-main / done, or it
   * has none). The 7.9 CLI loop + 7.6's GIT-WORKFLOW prompt variant tell the
   * agent to branch from / integrate into this branch so a dependency chain
   * stays on ONE lineage until a human merges the session PR. A ready item never
   * inherits more than one branch — conflicting lineages keep it out of the
   * ready set (`getReadiness`'s `conflictingSessionBranches`).
   */
  sessionBranch: string | null;
  /**
   * WHICH REPO to run this item in (Story 7.9 · MOTIR-1804) — the bare repo NAME
   * (`motir-core`), or `null` when Motir cannot say. This is the payload half of
   * the CLI's repo routing: `motir link add <repo> <path>` (7.9.1) maps a repo
   * NAME to a checkout path in `.motir.json`, and THIS is the field that tells
   * the CLI which name the item belongs to — so an item targeting repo B
   * dispatches with the agent's cwd inside B's checkout even when invoked from
   * repo A. The bare name (not `owner/name`) is deliberate: it is exactly the key
   * that override map and the `<root>/<repoName>` checkout convention use.
   *
   * RESOLVED, unlike `WorkItemDto.targetRepo` (the raw pin): the item's explicit
   * pin when it has one, else the SINGLE repo of the item's project when that is
   * unambiguous, else `null`. `null` is a real answer — "Motir does not know" —
   * and the CLI falls back to its link-root rule. It is NEVER a guess: with two
   * or more repos and no pin, dispatching into an arbitrary checkout is worse
   * than admitting the gap.
   *
   * The domain is the PROJECT's repository set (MOTIR-1783) and nothing else: a
   * project with no set resolves to `null` — it never inherits the workspace's
   * connected repos (MOTIR-4955 retired that compatibility rung).
   */
  targetRepo: string | null;
  /**
   * HOW to obtain {@link ReadyItemDispatchDto.targetRepo} — its HTTPS clone URL
   * (MOTIR-1783), or `null` when Motir does not know one.
   *
   * `targetRepo` is a bare NAME, resolved for the CLI's `<root>/<repoName>`
   * checkout convention: it answers an agent that ALREADY has the checkout. An
   * agent that does not had nothing to clone, which is what this closes.
   *
   * Independently nullable from `targetRepo`, and `null` is a real value that is
   * always PRESENT on the wire (never an omitted key, never `""`). It is null
   * whenever Motir cannot derive a URL: no repo resolved at all; the pin names a
   * repository that does not exist yet (a set row still being planned) or is no
   * longer connected; or the provider is one this build cannot address.
   */
  targetRepoCloneUrl: string | null;
  /**
   * The default branch of {@link ReadyItemDispatchDto.targetRepo} — what a fresh
   * clone lands on and what a new branch should be cut from — or `null` when
   * Motir does not know it (the same cases as
   * {@link ReadyItemDispatchDto.targetRepoCloneUrl}).
   *
   * Deliberately NOT defaulted to `"main"`: a guessed branch name is the same
   * class of error as a guessed repo, and the consumer can only fall back
   * sensibly if it can tell the difference between "main" and "unknown".
   */
  targetRepoDefaultBranch: string | null;
}

/**
 * Expansion-nudge payload (Subtask 7.11.7 / MOTIR-904) — returned when the
 * ready set is below the documented threshold AND at least one expandable stub
 * exists, so the page can surface a dismissible banner. `null` when the nudge
 * is suppressed (enough ready items or nothing expandable — no false nag).
 *
 * `threshold` is the documented constant so the UI can reference it in copy
 * without hard-coding.
 */
export interface ExpansionNudge {
  readyCount: number;
  nominatedKey: string;
  nominatedTitle: string;
  threshold: number;
}
