// DTOs for the project endpoints + surfaces. These define EXACTLY what
// crosses the HTTP / Server-Action boundary — no Prisma model leaks. Add
// fields here when the UI needs them, never on raw Prisma rows in a
// service return type.

export interface ProjectDTO {
  id: string;
  name: string;
  slug: string;
  identifier: string;
  /**
   * ISO timestamp the project was soft-deleted, or null when active.
   * `listProjects` only ever returns non-archived rows (always null here),
   * but `getActiveProject` can surface an archived pinned project so the
   * shell can flag it — see PRODECT_FINDINGS #29. Consumers branch on this
   * to render the "Archived" pill / "this project is archived" empty state.
   */
  archivedAt: string | null;
  /**
   * The project's ACCESS MODE (Story MOTIR-6169) — `workspace` (Open to the
   * workspace), `members` (Members only) or `public`. Surfaced on the DTO so the
   * active-project consumer branches WITHOUT a second round-trip: the
   * assignable-users scoping reads it to offer exactly the people who can enter.
   * The browse/edit POLICY itself is computed server-side
   * (`projectAccessService`); this is only the mode.
   */
  accessMode: 'workspace' | 'members' | 'public';
  /**
   * @deprecated The legacy level, DERIVED from the mode (`levelForMode`), so
   * `limited` is never emitted again. Kept while callers still read it; the
   * contract story removes it with the column.
   */
  accessLevel: 'open' | 'limited' | 'private' | 'public';
  /**
   * The project's uploaded IMAGE (MOTIR-2676) — an ABSOLUTE URL, or null when the
   * project has no mark. The column stores an object KEY; `toProjectDTO` runs it
   * through `storedAssetUrl` so every consumer receives something an `<img src>`
   * can use and nothing has to know where the bucket lives (the same read-side
   * resolution every `User.image` mapper does).
   *
   * `null` means the surface renders NOTHING beside the project's name — not a
   * monogram, not a generated tile (`docs/decisions/entity-marks.md` §3). It
   * REPLACED Story 6.8's preset icon/colour pair, dropped by MOTIR-2680 with
   * the picker and the renderer that were its only readers.
   */
  image: string | null;
  /**
   * The immutable onboarding-ran marker (Subtask 7.4 / MOTIR-1264) — the ISO
   * timestamp the project's FIRST plan was approved + materialized, or null when
   * the project NEVER onboarded (a `db:seed` tree or a migrate-existing project).
   * Rides the BASE DTO (a single project-row column, like `accessLevel`) so the
   * hot active-project read carries it WITHOUT a second round-trip: both gates —
   * the `/onboarding` redirect and the roadmap planning-origin cluster — read it
   * off `getActiveProject()`. null ⇒ enter onboarding / omit the cluster; a
   * string ⇒ redirect away / show the cluster.
   */
  onboardingRanAt: string | null;
  /**
   * AI-drafted explanations opt-in (Story 7.4 · MOTIR-850). When true, the
   * `generate_tree` planner drafts a "why this matters" `explanationMd`
   * (`explanationSource = ai_draft`) for every proposed item. Rides the BASE DTO
   * (a single project-row column, like `accessLevel`) so `aiGenerationService`
   * reads it off the hot active-project context and puts it in the generate-job
   * envelope WITHOUT a second round-trip. Defaults to `false` — every existing
   * project backfills to OFF (the toggle is SURFACED by the 7.13 AI-settings
   * panel, MOTIR-919).
   */
  aiGenerateExplanations: boolean;
  /**
   * How this project's pull requests are merged (Story MOTIR-4880 ·
   * `docs/decisions/approval-gates.md` §7). Rides the BASE DTO (a single
   * project-row column, like `accessLevel`) so the settings room and, later, the
   * merge gate read it off the active-project context WITHOUT a second round-trip.
   *
   * - `manual` — a person approves each green pull request before it merges.
   * - `auto` — Motir merges a green pull request with no approval asked.
   *
   * It REPLACED the workspace-tier merge field, which no DTO carries any more.
   */
  prMergeMode: PrMergeModeValue;
  /**
   * The reader-facing auto-translate switch (Story MOTIR-7738). When true, each
   * member reads this project's work content in their own interface language
   * across the covered surfaces. Rides the BASE DTO (a single project-row column,
   * exactly as `aiGenerateExplanations` and `prMergeMode` do) so a covered
   * surface reads it off the project it already holds, with no second round trip.
   * The settings read/flip is a different, gated read (`projectAutoTranslateSettingsService`).
   */
  autoTranslateWorkContent: boolean;
  /**
   * The project's KIND (Story MOTIR-13098 · MOTIR-13165) — `regular` for every
   * ordinary project, `build_directly` for the project created for a directly built
   * app. Rides the BASE DTO (a single project-row column) so every project read
   * carries it with no second round trip.
   */
  kind: ProjectKind;
  /**
   * The project's PHASE (Story MOTIR-7137 · MOTIR-13807) — `developing` until a person
   * marks the project launched, then `live`. Rides the BASE DTO (a single project-row
   * column, like `kind`) so every project read carries it with no second round trip.
   */
  phase: ProjectPhase;
  /**
   * ISO timestamp the project was created — the Details surface's "Created" row
   * (Story 6.5.3). OPTIONAL and loaded ONLY on the details-surface read path
   * (alongside `previousKeys`), so the hot reads (switcher list, active-project
   * resolution) keep their single project-row projection with NO `createdAt` on
   * the DTO — the deliberate "the DTO is not a raw Prisma row" decision the
   * create-path shape test enforces. Absent ⇒ "not loaded" (a hot read); a
   * string ⇒ loaded on the details path.
   */
  createdAt?: string;
  /**
   * The project's retired keys (Story 6.8), newest first — the details card's
   * "Previous keys" list. OPTIONAL: only the details-surface read path
   * (`updateDetails` / `changeKey` returns, and a details read) loads +
   * populates it, so the hot project reads (switcher list, active-project
   * resolution) stay a single project-row fetch with no alias join. Absent ⇒
   * "not loaded"; an empty array ⇒ "loaded, no previous keys".
   */
  previousKeys?: PreviousKeyDTO[];
}

/** One retired project key — the key string + when it was retired (ISO). */
export interface PreviousKeyDTO {
  identifier: string;
  retiredAt: string;
}

/** The two project kinds (Story MOTIR-13098), as they cross the DTO boundary. */
export type ProjectKind = 'regular' | 'build_directly';

/** Every project kind, in the order a surface lists them. */
export const PROJECT_KIND_VALUES: readonly ProjectKind[] = ['regular', 'build_directly'];

/** The two project phases (Story MOTIR-7137), as they cross the DTO boundary. */
export type ProjectPhase = 'developing' | 'live';

/** Every project phase, in the order a surface lists them. */
export const PROJECT_PHASE_VALUES: readonly ProjectPhase[] = ['developing', 'live'];

/** The two merge modes (`approval-gates.md` §7), as they cross the DTO boundary. */
export type PrMergeModeValue = 'auto' | 'manual';

/** Every merge mode, in the order a surface lists them. */
export const PR_MERGE_MODE_VALUES: readonly PrMergeModeValue[] = ['manual', 'auto'];

/** One folder as the Bugs room names it (Story MOTIR-4927 · MOTIR-4938). */
export interface BugDestinationFolderDto {
  id: string;
  name: string;
  /** The folder's name path, ROOT FIRST. */
  path: string[];
}

/**
 * A project's BUG DESTINATION as `Project settings → Bugs` renders it.
 *
 * `folder` is the stored pointer, resolved: the folder new bugs are filed into,
 * or `null` for the project root — a choice, not a gap. `bugsFolder` is "this
 * project's Bugs folder" the room's first choice names: the pointed folder when
 * it is still called Bugs, otherwise the ROOT folder called Bugs, or `null` when
 * the project has none. It is a LABEL match for display, never how a bug is filed.
 */
export interface BugDestinationDto {
  folder: BugDestinationFolderDto | null;
  bugsFolder: BugDestinationFolderDto | null;
}
