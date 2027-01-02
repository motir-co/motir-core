import type { PermissionKey } from '@/lib/permissions/catalog';
import type { ProjectKind, ProjectPhase } from '@/lib/dto/projects';
import { isProjectKindInScope } from '@/lib/settings/projectKindScope';
import { AUTHED_LANDING_PATH } from '@/lib/navigation/landing';
import { APPROVAL_ACT_PERMISSIONS } from '@/lib/approvalGates/actPermissions';
import { PLAN_ACT_PERMISSIONS, RUN_ACT_PERMISSIONS } from '@/lib/rooms/roomView';

// THE PROJECT-NAV GATING MAP (Story MOTIR-2258 · Subtask MOTIR-2471).
//
// The settings area is not the only place the shell offers rooms an actor cannot
// enter. The project nav lists ten destinations and the command palette lists its
// own navigations and actions, and both were gated on nothing more than "is
// there an active project". A viewer was offered **Plans**, whose page answers
// with the no-access state.
//
// ⚠️ ONE MAP, CONSUMED TWICE — and that is the whole design. It would be quicker
// to add a condition beside each row in the sidebar and another beside each entry
// in the palette, and it would work on the day it shipped. It would also
// guarantee the two disagree eventually, because they are edited by different
// people for different reasons and nothing makes them compare notes. The
// settings area already learned this (`projectSettingsNav.ts`: one registry,
// three consumers, a test that fails the build on drift), and this mirrors its
// shape deliberately.
//
// ⚠️ EVERY KEY WAS READ OFF THE DESTINATION, never inferred from the row's name.
// A row named Reports and a key named `report:view` look like an obvious pair;
// the risk is not that the guess is wrong so much as that nobody checks — and a
// wrong guess here fails in the direction that hides a room the person could
// have used, which nobody reports as a bug because they never knew it existed.
// The evidence for each pairing is on its own line below.
//
// ⚠️ `browse-only` IS A REAL ANSWER, not a gap. Most of the project nav genuinely
// is browse-gated, and a map that forced every row to name a permission would
// invite someone to invent one. A destination whose own page and services assert
// nothing beyond browse is recorded as `browse-only` and stays visible.

/**
 * What a nav destination requires: a catalog key, `browse-only` for a
 * destination that asserts nothing past `project:browse` — which every actor who
 * reaches this shell already holds — or ANY ONE of several keys (Story MOTIR-6179
 * · MOTIR-6332): a room whose door opens on its view-any key OR a way to act in
 * it, because either one gives the reader something to see there.
 */
export type NavRequirement = PermissionKey | 'browse-only' | { anyOf: readonly PermissionKey[] };

/**
 * The ROOM door (MOTIR-6332): the room's view-any key OR any key that lets the
 * reader act there. Deliberately WIDER than the room's Project view — an actor who
 * can act but lacks the view key still has a Mine view to use.
 */
function roomDoor(viewAny: PermissionKey, act: readonly PermissionKey[]): NavRequirement {
  return { anyOf: [viewAny, ...act] };
}

export interface NavAccessEntry {
  /** The route this row navigates to — the join key both surfaces resolve on. */
  href: string;
  requires: NavRequirement;
  /** WHERE the key was read from. Prose, so the next reader can re-check it. */
  evidence: string;
  /**
   * The project kinds this destination is offered in (Story MOTIR-13098 ·
   * MOTIR-13166). ABSENT means the regular kind alone — default closed — so every
   * shipped destination is unchanged and a build-directly destination must name
   * `build_directly`.
   */
  projectKinds?: readonly ProjectKind[];
  /**
   * Set on an entry whose href is a ROUTE-FAMILY ROOT: it also covers every route
   * under it (`/apps` covers `/apps/<buildId>`), which an exact-href lookup would
   * drop — the map's safe failure direction, and the wrong one for a per-record
   * address.
   */
  coversSubpaths?: boolean;
  /**
   * Set on a destination that exists for a LIVE project only (Story MOTIR-7138 ·
   * MOTIR-13855): on a developing project its page answers `notFound()`.
   */
  liveProjectsOnly?: true;
}

/**
 * Every project-scoped destination the shell offers, with what it requires.
 *
 * NOT the settings area: its rail, its deep links and its area door are
 * `projectSettingsNav.ts`'s, and this map must not re-decide them.
 */
export const PROJECT_NAV_ACCESS: NavAccessEntry[] = [
  {
    // The Workbench (Story MOTIR-2649 · MOTIR-2654, renamed by MOTIR-4782)
    // resolves the session and the ACTIVE project and asserts nothing past it,
    // exactly like `/dashboard` below. So the requirement is genuinely
    // `browse-only` — and it is in this
    // map anyway, because `canOfferNavDestination` answers FALSE for an href it
    // does not carry. That default is the right one (a room nobody vouched for
    // is not offered), and it means an omission here does not fail loudly: it
    // silently drops the row from the rail, which is the failure mode this file's
    // own header warns about. The totality guard in
    // `tests/settings/projectNavAccess.test.ts` is what makes that unmissable.
    href: AUTHED_LANDING_PATH,
    requires: 'browse-only',
    evidence:
      'app/(authed)/workbench/page.tsx resolves the session and getActiveProject(), then calls homeService for the one project. No permission is asserted beyond being able to see that project at all — which is what getActiveProject() already answered.',
  },
  {
    href: '/dashboard',
    requires: 'browse-only',
    evidence: 'The page resolves the session and the active project and asserts nothing further.',
  },
  {
    href: '/items',
    requires: 'browse-only',
    evidence: 'The page gates on `canBrowse` (6.4.6) and renders the no-access state below it.',
  },
  {
    href: '/pages',
    requires: 'page:view',
    evidence:
      'MOTIR-7277: every `pagesService` read asserts `page:view`; the page and the index answer ' +
      '`notFound()` to a reader without it (`docs/decisions/pages.md`).',
  },
  {
    href: '/ready',
    requires: 'browse-only',
    evidence: '`workItemsService.listReady` / `countReady` assert no key past the browse gate.',
  },
  {
    href: '/runs',
    requires: roomDoor('run:view_any', RUN_ACT_PERMISSIONS),
    evidence:
      'MOTIR-6331 · MOTIR-6335: `dispatchRunService.listRunsForProject` serves Project on ' +
      '`run:view_any` (`resolveRunScope`) and Mine to anyone, and `dispatchRunService.roomAccess` ' +
      'offers Mine on `work_item:edit` — what `dispatchRunService.open` asserts to start a run ' +
      '(`RUN_ACT_PERMISSIONS`). A reader with neither gets the page’s `notFound()`, so the door ' +
      'opens on exactly those keys.',
  },
  {
    // My agents (Story MOTIR-6860 · MOTIR-6874): the reader's own agent instances.
    href: '/my-agents',
    requires: 'instance:use',
    evidence:
      'MOTIR-6872: every `agentInstanceLifecycleService` method asserts `instance:use` ' +
      '(`resolveProject`), and `app/(authed)/my-agents/page.tsx` answers `notFound()` to a ' +
      'reader without it (agent-instances.md §8). Only the reader’s own agents are listed.',
  },
  {
    href: '/boards',
    requires: 'browse-only',
    evidence: 'The page gates on `canBrowse`; the board WRITES are gated in `boardsService`.',
  },
  {
    href: '/roadmap',
    requires: 'browse-only',
    evidence: 'The page gates on `canBrowse` (its own header comment says so).',
  },
  {
    // Releases (Story MOTIR-7138 · MOTIR-13855): what a live project ships, and when.
    href: '/releases',
    requires: 'browse-only',
    liveProjectsOnly: true,
    evidence:
      'The page gates on `project:browse` and answers `notFound()` on a project that is not ' +
      'live. Changing a release takes `project:administer`, which gates the controls inside it.',
  },
  {
    href: '/plans',
    requires: roomDoor('plan:view_any', PLAN_ACT_PERMISSIONS),
    evidence:
      'MOTIR-6330 · MOTIR-6334: `planSessionsService` serves Project on `plan:view_any` ' +
      '(`resolveScope`) and `planSessionsService.roomAccess` offers Mine on `ai:plan` or ' +
      '`ai:decide_plan` (`PLAN_ACT_PERMISSIONS` — authoring and deciding a plan). It is no ' +
      'longer `ai:view_plan`, the AUTHOR key (MOTIR-3188), which shut a Viewer out of a room ' +
      'the plan read admits them to. A reader with none gets the page’s `notFound()`.',
  },
  {
    href: '/backlog',
    requires: 'browse-only',
    evidence:
      '`backlogService` asserts no catalog key; the sprint writes live in `sprintsService`.',
  },
  {
    href: '/triage',
    requires: 'work_item:triage',
    evidence:
      '`triageService` asserts `work_item:triage` (MOTIR-2354, which moved it OFF `project:browse`). ' +
      "The page's own shipped gate is the older `canBrowse && canEdit` pair — this row follows the service.",
  },
  {
    href: '/reports',
    requires: 'report:view',
    evidence: '`reportsService` and `sprintsService` both assert `report:view`.',
  },
  {
    // ⚠️ A ROOM THAT SHOWS DIFFERENT READERS DIFFERENT THINGS (Story MOTIR-5299 ·
    // MOTIR-5302). It was `browse-only` because gating it on `approval:view_any`
    // alone would hide a reader's OWN decisions from them. MOTIR-6332 keeps that
    // property and closes the other gap: the door opens on the view key OR a way
    // to act (be routed or decide a gate), so a reader with neither — whose room is
    // empty by construction — is no longer offered it.
    href: '/approvals',
    requires: roomDoor('approval:view_any', APPROVAL_ACT_PERMISSIONS),
    evidence:
      'MOTIR-6333: `approvalGatesService.listRecords` serves Project on `approval:view_any` and ' +
      'Mine to a reader who can act — `APPROVAL_ACT_PERMISSIONS` (lib/approvalGates/actPermissions.ts), ' +
      'the decide door’s per-kind floors plus `approval:decide_any`, IMPORTED here so the door and ' +
      'the page cannot disagree. A reader with neither gets the page’s `notFound()`; a reader with ' +
      'either has something to see, so the door opens on any of them.',
  },
  {
    // ⚠️ BROWSE-ONLY, AND IT USED TO BE `ai:configure` (MOTIR-1768). The
    // destination moved: `/code-health` was an admin-only audit and is now ONE
    // SECTION of `/code`, whose other section — the project's repository set and
    // its index freshness — asserts nothing past browse.
    //
    // The row must therefore be VISIBLE to every member, or the collapse takes a
    // capability away rather than moving it (`design/code-context` §2.1, §3.1).
    // `aiConventionService` still asserts `ai:configure` and nothing about that
    // changed — the gate simply lives INSIDE the Health section now, which
    // renders its own admin-only empty state while Repositories keeps working on
    // the same page load. Gating the ROW on the stricter of its two sections
    // would hide the browse-reachable one behind the admin-only one.
    href: '/code',
    requires: 'browse-only',
    evidence:
      '`app/(authed)/code/page.tsx` gates only its Health SECTION: the ' +
      '`NotProjectAdminError` catch sets a flag rather than returning, so a member ' +
      'gets the repository list beside Health’s admin-only state. ' +
      '`resolveCodeContextState` asserts nothing past browse.',
  },
  {
    href: '/filters',
    requires: 'browse-only',
    evidence:
      'The page gates on `canBrowse`; `saved_filter:manage` gates AUTHORING a filter, not reading the list.',
  },
  {
    // The App destination (Story MOTIR-13098 · MOTIR-13166): a build-directly
    // project's one primary row. Keyed on the route-family root `/apps` — the
    // prefix of the per-build page MOTIR-8364 fixes at `app/(authed)/apps/[buildId]`
    // — and it covers every address under it.
    href: '/apps',
    requires: 'browse-only',
    projectKinds: ['build_directly'],
    coversSubpaths: true,
    evidence:
      'The page it opens does not exist at this commit (`app/(authed)/apps`: not found in ' +
      '`motir-co/motir-core` at ff04e67), so no page gate could be read off it; the design draws the ' +
      'App row as a build-directly project’s one primary row for every member. Re-read the pairing ' +
      'when the app-page story (MOTIR-8364) ships the page.',
  },
  {
    // The Build history destination (Story MOTIR-9816 · MOTIR-13586, design § 17.3): the
    // second primary row of a build-directly project, directly under Build. It sits
    // AFTER `/apps` and is matched by its exact href, so the family root's
    // `coversSubpaths` never has to answer for it.
    href: '/apps/history',
    requires: 'browse-only',
    projectKinds: ['build_directly'],
    evidence:
      '`app/(authed)/apps/history/page.tsx` reads `memberPageContext()` and answers ' +
      '`notFound()` for any project whose kind is not `build_directly`; its read ' +
      '(`directChangeService.listChangeHistory`) and its next-page action assert browse ' +
      'access and no `app:deploy`, so every member who can browse the project reads it.',
  },
];

/** The AI planning entry point (`plan-with-ai`, and the sprint-planning door). */
export const AI_PLANNING_REQUIREMENT: NavRequirement = 'ai:plan';

/**
 * The CREATE entry point in the command palette (MOTIR-6175): `work_item:edit`,
 * what `workItemsService.createWorkItem` asserts. The palette row is an entry
 * point with no disabled form, so it is offered only on this key; the top-bar
 * `+` keeps teaching the action, drawn disabled with its reason.
 */
export const CREATE_WORK_ITEM_REQUIREMENT: NavRequirement = 'work_item:edit';

const BY_HREF = new Map(PROJECT_NAV_ACCESS.map((entry) => [entry.href, entry]));

/**
 * Whether `href` may be OFFERED to an actor holding `held`.
 *
 * ⚠️ An href this map does not carry answers `false`, deliberately. A row added
 * later without a map entry disappears rather than shipping ungated by
 * omission — noisy, and the totality test above it fails first anyway, but the
 * failure direction is the safe one.
 */
export function canOfferNavDestination(
  href: string,
  held: ReadonlySet<PermissionKey>,
  projectKind: ProjectKind = 'regular',
  projectPhase: ProjectPhase = 'developing',
): boolean {
  const entry = resolveNavEntry(href);
  if (!entry) return false;
  if (!isProjectKindInScope(entry.projectKinds, projectKind)) return false;
  if (entry.liveProjectsOnly && projectPhase !== 'live') return false;
  return satisfiesRequirement(entry.requires, held);
}

/** The entry an href equals, else the route-family entry whose href is a strict path prefix of it. */
function resolveNavEntry(href: string): NavAccessEntry | undefined {
  const exact = BY_HREF.get(href);
  if (exact) return exact;
  return PROJECT_NAV_ACCESS.find((e) => e.coversSubpaths === true && href.startsWith(`${e.href}/`));
}

/** Whether a requirement (e.g. {@link AI_PLANNING_REQUIREMENT}) is satisfied. */
export function satisfiesRequirement(
  requires: NavRequirement,
  held: ReadonlySet<PermissionKey>,
): boolean {
  if (requires === 'browse-only') return true;
  if (typeof requires === 'object') return requires.anyOf.some((key) => held.has(key));
  return held.has(requires);
}
