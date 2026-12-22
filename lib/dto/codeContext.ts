import type { CodeGraphIndexState } from '@/lib/codeGraph/indexState';

// The CODE-CONTEXT DTOs (Story MOTIR-1754 · MOTIR-1767) — what a PROJECT's
// planning surfaces are told about the code Motir can read for them.
//
// ⚠️ THERE IS NO VERDICT TYPE HERE, AND THAT IS THE POINT OF THIS FILE'S SECOND
// REVISION. It first shipped a `CodeRepoVerdict` of its own —
// `current | stale | indexing | never_indexed` — computed by a `resolveVerdict`
// in the service beside it. `lib/codeGraph/indexState.ts` (MOTIR-4724) is THE ONE
// derivation of those states, `tests/codeGraph/indexState.test.ts` asserts that no
// second implementation of "stale" exists under `lib/`, and that module's own
// header names *the `Code` page (MOTIR-1754)* as a surface that must not be able
// to disagree with it. So the state is IMPORTED, never re-declared: a second
// union would compile, diverge silently, and put a different answer on a
// different screen.
//
// ⚠️ AND THE VOCABULARY IS NOT A RENAME OF THE OLD ONE. The states are
// `never | indexing | indexed | stale`, and `indexed` is deliberately NOT
// `current`: a null head sha means "not known yet", never "up to date", so
// claiming currency would tell somebody their graph matches their code at the
// exact moment they are deciding whether to trust a plan built from it.

/** One repository of the PROJECT's configured set, with what Motir knows about its graph. */
export interface CodeContextRepoDTO {
  /** `owner/name` — the ref the code graph is keyed on. */
  repoRef: string;
  /** The git-provider discriminator (`github` / `gitlab`). */
  provider: string;
  /** The shipped four-state answer. Imported, never re-derived. */
  indexState: CodeGraphIndexState;
  /**
   * When the graph was last built. Rendered as "indexed <when>" and NEVER used to
   * decide staleness — `indexedAt` is a timestamp and staleness is a sha
   * comparison, which is the distinction `indexState.ts` exists to hold.
   */
  indexedAt: Date | null;
  /**
   * How far the default branch has moved past the graph, IN COMMITS.
   *
   * ⚠️ `null` IS A FIRST-CLASS ANSWER, not a gap: the pair was never counted, has
   * since moved, or has no common ancestor. It is emphatically not `0`, which
   * would say the graph MATCHES the code.
   *
   * ⚠️ THIS FIELD USED TO READ *"ALWAYS `null` TODAY"* and no longer is —
   * MOTIR-4644 shipped its producer (`lib/codeGraph/driftCount.ts` plus the
   * off-render-path sweep), so a counted pair now carries its number. The note
   * is corrected rather than deleted because the REASON it was null is still the
   * reason the count needs a producer at all: telling `stale` from `indexed`
   * needs only a sha inequality, which `indexState.ts` does, while COUNTING the
   * commits between two shas needs a commit-graph read neither column holds.
   *
   * It is carried rather than dropped because a CONSUMER already depends on the
   * distinction: `isBadlyStale` pauses the auto-cadence on a THRESHOLD, never on
   * any drift, and `indexState === 'stale'` cannot stand in for it — an active
   * repository is a few commits behind between every push, so conflating the two
   * would pause the cadence permanently for exactly the projects doing the most
   * work.
   */
  commitsBehind: number | null;
  /**
   * THE PAIR THE DRIFT IS ABOUT (MOTIR-10094): the commit the graph was built
   * from, and the default branch's head as last mirrored — `null` while either is
   * not known yet. Facts, never a verdict: whether the two differ is
   * `graphTrailsHead`'s (`lib/codeGraph/indexState.ts`), and what changed between
   * them is a host compare made on demand by the code-graph read.
   */
  indexedSha: string | null;
  defaultHead: string | null;
  /**
   * ⚠️ IS THE REFRESH DEAD? (Story MOTIR-1754 · MOTIR-2105.)
   *
   * `true` when the run that last claimed this repository reached a TERMINAL
   * state — `failed` or `abandoned` — so the graph will keep drifting until
   * somebody acts. `false` is *nothing says it is dead*, which covers a healthy
   * pipeline that has simply not run yet as well as one that just succeeded.
   *
   * ⚠️ IT IS THE FACT THAT WAS ONLY EVER IN THE DLQ. A stale graph whose refresh
   * dead-lettered and a stale graph with a refresh queued behind it were the
   * same thing to every product surface: both `stale`, both still answering
   * every tool call, and only one of them ever getting better. 35 dead-letters
   * accumulated over 48 hours and nobody noticed, because the one surface that
   * knew was a job-runs tab where that volume reads as background.
   *
   * ⚠️ NEVER INFERRED FROM DRIFT. Being far behind is not evidence that anything
   * failed — an active repository is behind between every push.
   */
  refreshFailing: boolean;
}

/** The project's whole code-context answer. */
export interface CodeContextDTO {
  /**
   * Whether the planner would get `context.code` at all for this project — i.e.
   * whether its configured set contains at least one REALIZED repository.
   */
  hasCodeContext: boolean;
  /** The project's repositories, in the set's own order. Empty when there are none. */
  repos: CodeContextRepoDTO[];
  /**
   * Whether anybody has reported implementing work in this project. Drives the
   * "connect your code" prompt: a project nobody has built in yet is not one to
   * nag. Deliberately NOT "any done item" (a migrated tracker is full of those,
   * implemented by nobody through Motir) and NOT "any pull-request link" (which
   * presumes the very connection the affordance is asking for).
   */
  hasImplementedWork: boolean;
}

/**
 * DOES THE REPOSITORY'S SEARCH ANSWER? (Bug MOTIR-12245 · design MOTIR-12506,
 * design/code-context/design-notes.md §18.) Read live from motir-ai's
 * `indexedCommit.searchIndex` and derived once, by `lib/codeGraph/searchIndexState.ts`.
 *
 * A SEPARATE fact from {@link CodeContextRepoDTO.indexState}, deliberately not a
 * fifth index state: a current graph can be unsearchable and a stale one searchable,
 * so the row carries at most one freshness warning AND at most one search line
 * (§18.3). `null` means nothing was said about search — the repository has no graph,
 * the AI layer is not configured, or the service predates the member — and draws
 * nothing.
 *
 * - `answering` — a search answers at `answeringCommit` (also a rebuild while an
 *   older index still answers). Nothing is drawn.
 * - `building` — nothing older answers and a rebuild `job` is queued or running.
 *   A neutral line naming the job (§18.2 state 2).
 * - `missing` — nothing answers and nothing is building it until a re-index queues
 *   a rebuild. The warning (state 3).
 * - `unavailable` — the status read itself failed; `code` is the error's. Claims
 *   neither that search answers nor that it is broken (state 8).
 *
 * `lastFailure` is the `index_search` job's, shown as the service wrote it (state 4).
 */
export type CodeSearchIndexDTO =
  | { state: 'answering'; answeringCommit: string }
  | {
      state: 'building';
      job: CodeSearchIndexJobDTO;
      lastFailure: CodeSearchIndexFailureDTO | null;
    }
  | {
      state: 'missing';
      incompleteLayers: number;
      incompleteSince: string | null;
      lastFailure: CodeSearchIndexFailureDTO | null;
    }
  | { state: 'unavailable'; code: string };

/** The `index_search` job building the head's search index (ISO timestamps). */
export interface CodeSearchIndexJobDTO {
  jobId: string;
  commit: string;
  state: string;
  enqueuedAt: string;
  startedAt: string | null;
}

/** The newest failed `index_search` job, verbatim from the service. */
export interface CodeSearchIndexFailureDTO {
  reason: string;
  commit: string;
  message: string;
  failedAt: string;
}

/** Each repository's search answer, by `repoRef`. A ref absent from the map was not read. */
export type CodeSearchIndexesDTO = Record<string, CodeSearchIndexDTO | null>;

/** A first index's stage that has not completed: every stage but `complete`. */
export type CodeFirstIndexStageDTO = 'fetch' | 'parse' | 'build' | 'load' | 'search';

/** How far a counted stage has got. */
export interface CodeFirstIndexCountDTO {
  done: number;
  total: number;
}

/**
 * A repository's FIRST index while it is under way or after it failed (MOTIR-12758,
 * design/code-context §19), from `lib/codeGraph/firstIndexState.ts`. A complete
 * first index, or a status that says nothing, is no DTO at all: the row reads as
 * before. ISO timestamps.
 */
export type CodeFirstIndexDTO =
  | {
      state: 'running';
      commit: string;
      stage: CodeFirstIndexStageDTO;
      startedAt: string | null;
      /** The current stage's count, when it has one (parse and load do). */
      count: CodeFirstIndexCountDTO | null;
    }
  | {
      state: 'failed';
      commit: string;
      failedStage: CodeFirstIndexStageDTO;
      /** Where a resume starts. */
      resumeFrom: CodeFirstIndexStageDTO;
      /** True when the failed attempt's saved work expired, so a resume starts over. */
      restart: boolean;
      reason: string | null;
      message: string | null;
      failedAt: string | null;
    };

/** Each repository's first index, by `repoRef`. A ref absent from the map draws nothing. */
export type CodeFirstIndexesDTO = Record<string, CodeFirstIndexDTO | null>;

/** The latest failed precise run, as the row's warning says it (MOTIR-13140, §20.6 panel 6). */
export interface CodePreciseFailureDTO {
  root: string;
  indexer: string;
  reason: string;
  message: string;
  failedAt: string;
  /**
   * The folder NAME the failure's button skips: the failed root's last segment, because
   * the list holds names, never paths (§20.7). Null when the root is the repository's
   * top folder — there is no folder to skip (panel 6c).
   */
  skipName: string | null;
}

/**
 * What a repository's Codebase row says about precise reading (MOTIR-13140, design
 * MOTIR-13138 §20). `unavailable` is a failed read (panel 8a), `no_indexer` the repository
 * no precise indexer covers (panel 9), `reading` the line with its two counts.
 */
export type CodePreciseSkipDTO =
  | { state: 'unavailable' }
  | { state: 'no_indexer' }
  | {
      state: 'reading';
      /** Projects the latest indexed commit is read precisely at. */
      projectCount: number;
      /** Folder names in force: the defaults, less the stopped, plus the added. */
      folderCount: number;
      failure: CodePreciseFailureDTO | null;
    };

/** Each repository's precise-reading line, by `repoRef`. A ref absent from the map draws none. */
export type CodePreciseSkipsDTO = Record<string, CodePreciseSkipDTO | null>;

/** The skipped-folders dialog's content for one repository (MOTIR-13140, §20.6). */
export interface SkippedFoldersViewDTO {
  /** The default list, in the code graph's order. */
  defaults: string[];
  /** The list in force: what a repository skips today. */
  folders: string[];
  /** Whether the repository holds its own list, differing from the default. */
  changed: boolean;
  /** The latest indexed commit's skips and projects; null before any commit is indexed. */
  latestCommit: {
    sha: string;
    skipped: { root: string; folder: string }[];
    read: { root: string; indexer: string }[];
  } | null;
  /** Whether the reader holds `repository:manage` — the dialog draws no editing without it. */
  canManage: boolean;
}
