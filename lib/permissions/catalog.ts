// The permission CATALOG (Epic MOTIR-2254 · Story MOTIR-2255 · Subtask
// MOTIR-2260) — the single, code-owned, exhaustive list of the permissions
// Motir enforces. Pure data + pure helpers: no Prisma client, no IO, no React,
// so it imports cleanly from the server, the client and a test.
//
// ⚠️ A PERMISSION IS CODE, NEVER A ROW A USER AUTHORS. A key exists here
// because the product has an operation it governs. Letting a user invent one
// would put a switch on a settings page that controls nothing — the precise lie
// this model exists to prevent.
//
// The key set is derived from `docs/decisions/permission-inventory.md`
// (MOTIR-2274), which walks every `app/api/**/route.ts`, every `'use server'`
// action and all 122 services and records a DECIDED policy per operation. The
// first eleven keys came from the eleven predicates in `lib/projects/access.ts`;
// the inventory established that those eleven were one corner of the surface,
// so the catalog now covers what the product actually does.
//
// ⚠️ EVERY KEY CARRIES AN `enforcement`. `enforced` means a shipped gate
// consults it today. `planned` means the inventory justified it and no card has
// wired the call sites yet. This is what lets the vocabulary be named in one
// change and enforced in another WITHOUT weakening the orphan guard: that guard
// keeps full strength over `enforced` keys, and a `planned` key is excluded from
// `getRoleCatalog`, so it can never render as a switch.
//
// The `planned` list empties across TWO stories, and the split is deliberate:
//   * MOTIR-2256 — the twelve ADMINISTRATIVE keys that fall out of
//     `project:administer`. Behaviour-neutral for the built-in roles wherever
//     the umbrella already stood, because Admin holds all twelve.
//   * MOTIR-2291 — the eight MEMBER-FACING keys, whose operations are governed
//     by NOTHING today; wiring them removes capability from real actors, which
//     is a different kind of change and is argued on its own.
// (`repository:connect` WAS the twenty-first. MOTIR-2294 RETIRED it rather than
// wiring it: all six of its operations — the GitHub and GitLab OAuth legs,
// `/api/github/setup` and `/api/github/organizations` — bind an installation to a
// WORKSPACE and resolve no project at all, so no project role could ever govern
// them. Attaching a repository TO a project is `repository:manage`, which stays.
// A key with no operation behind it is exactly the lie the opening rule forbids.)
//
// The `resource:action` form is the mirror convention (Plane names permissions
// `workitem:edit`; Jira's permission names read the same way).
//
// ⚠️ SUPERSEDED — READ `docs/decisions/token-permissions.md` (MOTIR-2573,
// 2026-08-10). This header used to say:
//
//   ⚠️ "PERMISSION", NOT "SCOPE". `lib/mcp/scopes.ts` deliberately records that
//   an API-token SCOPE is a separate axis — it NARROWS its owner's role and
//   gates MCP operations. The two vocabularies stay distinct; nothing here is a
//   scope and nothing there is a permission.
//
// It rested on a premise that expired: that this catalog was a project-access
// model too narrow to describe what a token reaches. With 31 enforced keys it
// describes exactly that, so an API TOKEN now GRANTS keys from THIS catalog —
// the grantable subset being the keys some token-reachable operation asserts
// (`lib/tokens/grant.ts`). The COMPOSITION rule is unchanged and is the part of
// the old statement that survives: a grant NARROWS its owner's role and the two
// are intersected at dispatch. Nothing here is a scope, because scopes are gone.
//
// ⚠️ `ai:view_plan` AND `ai:decide_plan` ARE AUTHOR AND DECIDE, AND NEITHER IS A
// VIEW (MOTIR-3188, 2026-08-20). Every plan READ runs on `project:browse` —
// `planReviewService.getPlanReview` is `canBrowse`-enforced, and so are the v1
// plan routes and the `get_plan` / `get_plan_status` MCP rows. So:
//
//   * `ai:view_plan` gates the AUTHOR writes on a plan — `addProposals`,
//     `markPlanned`, and `editAddProposal` (both its callers). Its NAME is a
//     survivor of the conflation below and is knowingly wrong; renaming it is a
//     migration over a persisted `role_definition.permissions` value and is its
//     own card (`docs/decisions/agent-authored-plans.md` AMENDMENT 5).
//   * `ai:decide_plan` gates the two DECISIONS — `approvePlan`, which
//     MATERIALIZES a proposed subtree into real work items, and `declinePlan`.
//
// They were ONE key until MOTIR-3188, on the shipped argument that reading a
// plan and acting on it are the same surface. That held while every reviewer was
// a person under a BUILT-IN role (`member` holds both, `viewer` neither), and
// two changes broke it: MOTIR-2257's custom roles grant EXACTLY what an admin
// ticks off a grid — so ticking a switch labelled "view" conferred bulk
// work-item creation — and MOTIR-2984/-2988 put plan AUTHORING on a machine
// token, which is precisely the actor that should be able to draft without
// being able to enact.
//
// The split is behaviour-neutral on the built-in roles BY CONSTRUCTION: both
// keys sit in `ROLE_GATED_PERMISSIONS` and in `member`, and in neither `viewer`
// nor `IMPLICIT_WORKSPACE_MEMBER_PERMISSIONS`. What changes is that a custom
// role can now withhold one without the other.
//
// ⚠️ AND THE VIEW HALF NOW HAS ITS OWN KEY — `plan:view_any` (MOTIR-6328,
// Story MOTIR-6179). "Every plan READ runs on `project:browse`" above was the
// state until that story; `plan:view_any` is the key the Plans room's Project
// tab — every plan of the project — asserts, and every built-in role that
// browses holds it. `ai:view_plan` is NOT renamed and NOT repurposed: it keeps
// the AUTHOR meaning described above, so granting a Viewer every plan to READ
// grants them nothing to WRITE.

// ⚠️ `work_item:archive` AND `work_item:delete` ARE REVERSIBLE AND IRREVERSIBLE,
// AND THEY WERE ONE KEY (MOTIR-3629, 2026-08-26). The same shape as the split
// directly above, one domain over: one key spanning two operations of different
// severity, so granting the benign one conferred the dangerous one.
//
// `permission-inventory.md` R42 grouped archive with delete because both
// "cascade over a subtree". Archive does not — `archiveWorkItem` stamps
// `archivedAt` on ONE row and leaves the children live, which the route and the
// MCP tool description both say in their own words. So the two were grouped on
// the single property archive does NOT have, and they differ on BOTH axes that
// make delete dangerous: reversibility and blast radius.
//
// The vocabulary was already paying for the missing term in two places, which is
// what a missing term looks like: `/api/v1` exposes archive and not delete, so
// its route audit had to admit the archive PATHS by name because the permission
// could no longer express the difference (that exception is deleted with this
// key); and `lib/mcp/scopes.ts` still carried `work_items:archive` and
// `work_items:delete` as two legacy scopes that had collapsed onto one key.
//
//   * `work_item:archive` gates `archiveWorkItem` / `unarchiveWorkItem` — the
//     reversible, non-cascading soft-remove, on all three seams (the service, the
//     two MCP tools, the two `/api/v1` operations).
//   * `work_item:delete` keeps the irreversible subtree delete and its dry run,
//     and stays the ONE key {@link PERMISSION_IMPLICATIONS} implies from, the one
//     `IRREVERSIBLE_PERMISSIONS` names, and the one `/api/v1` does not expose.
//
// It is NOT behaviour-neutral, deliberately: `member` gains `work_item:archive`
// (`builtinRoles.ts`), because a member could already see the Archive row and
// earn a 403 on it, and "may not destroy a subtree" was never meant to say "may
// not tidy your own board". `docs/decisions/token-permissions.md` §10 records
// that and the back-compatibility decision.

/**
 * The domain groups, in the order a UI renders them. Every permission carries
 * exactly one, and a domain with no permissions is a guard failure (an empty
 * heading is a worse surface than a missing one).
 */
export const PERMISSION_DOMAINS = [
  'project',
  'work_item',
  'comment',
  'attachment',
  'watcher',
  // MOTIR-5292 — DECIDING an approval gate routed to somebody else. Its own domain
  // rather than `work_item`, because the act is on the GATE — a decision record
  // with its own lifecycle (`docs/decisions/approval-gates.md`) — and the
  // Approvals room's `approval:view_any` (MOTIR-5305) joins it here. Placed with
  // the other acts on ONE item's belongings (comments, attachments, watchers).
  'approval',
  // MOTIR-6328 — the Plans and Runs rooms' own domains, immediately after
  // `approval` so the three rooms' view-any keys render together in the role
  // grid (Story MOTIR-6179). One domain per room rather than folding plan
  // viewing into `ai`: the `ai` domain is the planner's AUTHORING and
  // configuration keys, and "may see every plan" is a read a Viewer holds.
  'plan',
  'run',
  // MOTIR-6872 — a user's own AGENT INSTANCES (`docs/decisions/agent-instances.md`
  // §8). Its own domain beside `run`: running a billed machine of your own is not
  // an act on anybody's run, and folding it into `ai` or `work_item` would let a
  // workspace grant one without the other only by accident.
  'instance',
  // Story MOTIR-5752 · MOTIR-7277 — a project's PAGES (`docs/decisions/pages.md`
  // §5). Its own domain: a page is not a work item, and folding its keys into
  // `work_item` would let a role edit pages only as a side effect of editing items.
  'page',
  'public_request',
  'member',
  'board',
  'sprint',
  'workflow',
  'field',
  'estimation',
  'report',
  'repository',
  // MOTIR-5258 · MOTIR-5260 — a third-party CREDENTIAL is its own domain. It is
  // not `repository` (that domain governs which repositories a project uses, and
  // an error monitor is not one) and folding it onto `project:administer` would
  // silently widen a project-admin key into credential management, which is a
  // grant nobody chose. One key per manageable domain is the catalog's own
  // pattern — `repository:manage`, `automation:manage`, `workflow:manage`.
  'integration',
  'import',
  'ai',
  // MOTIR-13483 — a directly built APP is its own domain: putting it online acts
  // on neither a repository nor a work item.
  'app',
] as const;

/**
 * Whether a key is wired to a gate yet.
 *
 *   * `enforced` — a shipped `assertCan*` / predicate consults it TODAY.
 *   * `planned`  — justified by a row in docs/decisions/permission-inventory.md,
 *                  awaiting MOTIR-2256 (administrative) or MOTIR-2291
 *                  (member-facing). NEVER offered to a user.
 */
export type PermissionEnforcement = 'enforced' | 'planned';

/** One catalog domain — the group a permission renders under. */
export type PermissionDomain = (typeof PERMISSION_DOMAINS)[number];

/**
 * Every permission Motir enforces, in `resource:action` form. Frozen and
 * exhaustive: {@link PermissionKey} is derived from it, so every consumer is
 * exhaustive by construction and a key that does not exist fails to compile.
 *
 * Grouped by domain in {@link PERMISSION_DOMAINS} order, and within a domain the
 * `enforced` keys come before the `planned` ones. See PERMISSION_META for each
 * key's domain and enforcement, and the inventory document for the operation
 * that justifies it.
 */
export const PERMISSIONS = [
  'project:administer',
  'project:browse',
  // MOTIR-13483 — creating a project in the workspace. A workspace question: no
  // project exists yet when it is asked (`resolveWorkspacePermissions`).
  'project:create',
  // ⚠️ BESIDE the other `project`-domain keys, not appended at the end, and the
  // placement is load-bearing (MOTIR-3361). Every domain's keys are contiguous
  // here, and the token-permission PICKER groups by domain while rendering each
  // group in THIS order — so `permissionsByDomainForTokens()` reproduces the flat
  // list only while the two agree. These arrived at the end while neither was
  // grantable, which hid the break; the moment a tool asserted `lesson:manage`
  // it became grantable and the picker's order stopped matching. Placement in
  // this file follows the DOMAIN, never the key's name prefix — which is why
  // `project:manage_access` sits with `member:manage` and not here.
  'lesson:view',
  'lesson:manage',
  // MOTIR-3553 — RECORDING that a lesson's mistake happened again. Beside its
  // siblings for the same domain reason, and SEPARATE from `lesson:manage` for a
  // reason the two acts make obvious once stated: managing a lesson CHANGES the
  // standing instructions the planner is given, and reinforcing one changes
  // nothing about what it says. Folding it into `manage` would mean a routine
  // run had to be able to RETIRE a lesson in order to record that one applied.
  'lesson:reinforce',
  'work_item:edit',
  // MOTIR-3629 — REVERSIBLE removal, split out of `work_item:delete`, and placed
  // BEFORE it so the domain reads in order of severity: edit a field, hide a
  // row, destroy a subtree. The two were one key because `permission-inventory.md`
  // R42 grouped them on "cascades over a subtree" — which is false of archive
  // (`archiveWorkItem` stamps `archivedAt` on ONE row; children are untouched),
  // so a grantor who wanted to say "you may tidy the board" had to say "you may
  // destroy a tree". They differ on BOTH axes that make delete dangerous —
  // reversibility and blast radius — and the key governing them was named after
  // the destructive one.
  'work_item:archive',
  'work_item:delete',
  'work_item:triage',
  // ⚠️ `work_item:merge_pull_request` WAS HERE (MOTIR-4793) and is RETIRED (Bug
  // MOTIR-5603 · MOTIR-5616). It was the floor the `pull_request_merge` handler named,
  // and it existed for that handler alone; the gate that replaced it carries
  // `work_item:edit` as its floor, which every holder of the retired key already had.
  // A permission that grants nothing is worse than clutter on a roles surface meant to
  // describe what a person can do — somebody would grant it and expect an effect.
  'comment:add',
  'comment:moderate',
  'attachment:create',
  'attachment:delete_any',
  'watcher:manage',
  // MOTIR-5292 — the `_any` half of the approval-gate authority rule: the
  // assignee (or the reporter of an unassigned item) decides their OWN gate, and
  // this key decides ANYONE's — the shape `attachment:delete_any` and
  // `comment:moderate` already give "act on what is not yours".
  'approval:decide_any',
  // MOTIR-5305 — SEEING every approval record of a project, other people's
  // included: the Approvals room's full view. `_any` as in `attachment:delete_any`,
  // and what it does NOT cover is part of its definition — records ROUTED TO you
  // and records YOU DECIDED need no key beyond `project:browse`, because those are
  // relationships to a row, not permissions. The key only WIDENS a reader's view
  // from their own records to the project's. Named `planned` by MOTIR-5305 and
  // enforced by MOTIR-5301, whose `approvalGatesService.listRecords` consults it.
  'approval:view_any',
  // MOTIR-6328 — SEEING every plan of the project, and SEEING every agent run of
  // it: the Plans and Runs rooms' Project tab (Story MOTIR-6179), named after
  // `approval:view_any` so the three rooms read alike. Each is a VIEW key only —
  // `plan:view_any` is split from `ai:view_plan`, which keeps its (misnamed)
  // AUTHOR meaning, and `run:view_any` confers no way to start a run. Placed in
  // their own domains, contiguously, for the picker-order reason above.
  'plan:view_any',
  'run:view_any',
  // MOTIR-6872 — create, wake, hibernate and delete YOUR OWN agent instances on
  // this project (§8). It never grants another user's instance: every read and
  // operation is also owner-scoped, whatever keys the reader holds.
  'instance:use',
  // Story MOTIR-5752 · MOTIR-7277 — reading and writing a project's pages
  // (`docs/decisions/pages.md` §5) — and Story MOTIR-5755 · MOTIR-7419 —
  // PERMANENTLY deleting an archived page. All three page keys are present.
  // Archive and restore ride `page:edit` (they are reversible); only the
  // irreversible delete needs `page:delete`, which implies `page:edit` below.
  'page:view',
  'page:edit',
  'page:delete',
  'public_request:comment',
  'public_request:submit',
  'public_request:upvote',
  'member:manage',
  'project:manage_access',
  'board:configure',
  'sprint:manage',
  'automation:manage',
  'workflow:manage',
  'component:manage',
  'field:manage',
  'label:manage',
  'estimation:manage',
  'report:view',
  'saved_filter:manage',
  // MOTIR-5293 — the "ANYONE'S filters" tier: see other people's private
  // filters, manage and reassign any project-shared one. Its own key rather than
  // a widening of `saved_filter:manage`, which the built-in Member set holds —
  // folding the two would let every member read every private filter. `_any`
  // as in `attachment:delete_any`: the owner acts on their own row regardless,
  // and this key is what reaches everybody else's.
  'saved_filter:manage_any',
  'repository:manage',
  'repository:manage_access',
  // MOTIR-5260 — connecting, listing and disconnecting a third-party MONITOR
  // credential. Placed BESIDE its domain's start, contiguously, because the
  // token picker groups by domain while rendering in this order (MOTIR-3361).
  'integration:manage',
  'import:run',
  'ai:configure',
  'ai:plan',
  'ai:view_plan',
  'ai:decide_plan',
  // MOTIR-13483 — putting a directly built app, or a finished change to one,
  // online. Held in the workspace, for directly built apps only.
  'app:deploy',
] as const;

/** One permission key — the union derived from {@link PERMISSIONS}. */
export type PermissionKey = (typeof PERMISSIONS)[number];

/** A permission's render metadata: its group and its two i18n keys. */
export interface PermissionDescriptor {
  key: PermissionKey;
  domain: PermissionDomain;
  /** Whether a gate consults this key today — see {@link PermissionEnforcement}. */
  enforcement: PermissionEnforcement;
  /** i18n key for the human label (under the `permissions` namespace). */
  labelKey: string;
  /** i18n key for the one-line description shown beside the label. */
  descriptionKey: string;
}

/**
 * The i18n SLUG for a permission key — the `:` replaced by `_`, because
 * next-intl treats `.` as its path separator and a raw `resource:action` key
 * would read awkwardly inside one. `work_item:edit` → `work_item_edit`, so the
 * label key is `permissions.work_item_edit.label`. Domains are a closed set, so
 * the flattening is unambiguous.
 */
export function permissionSlug(key: PermissionKey): string {
  return key.replace(':', '_');
}

/**
 * The domain + ENFORCEMENT of each permission. Total over {@link PERMISSIONS}.
 *
 * `enforced` — a shipped gate consults this key today.
 * `planned`  — the inventory (docs/decisions/permission-inventory.md) justified it and
 *              MOTIR-2256 / MOTIR-2291 have not wired it yet. A planned key
 *              NEVER reaches a user.
 */
const PERMISSION_META: Record<
  PermissionKey,
  { domain: PermissionDomain; enforcement: PermissionEnforcement }
> = {
  'project:administer': { domain: 'project', enforcement: 'enforced' },
  'project:browse': { domain: 'project', enforcement: 'enforced' },
  // `enforced` on arrival — `projectAccessService.assertCanCreateProject` consults it.
  'project:create': { domain: 'project', enforcement: 'enforced' }, // MOTIR-13483
  // MOTIR-3336 — the LESSON library, split read from change. Two keys rather
  // than one because reading what the planner concluded and changing what it
  // applies are different acts with different blast radii, and the interesting
  // future role is the one that may read and not change — which a single key
  // makes impossible to express. Two rather than three because retiring a
  // lesson and adding one are both edits to the standing instructions the
  // planner receives; `lesson:manage` is named for the LIBRARY, not for
  // retiring, so the next caller does not have to widen its meaning silently.
  //
  // `project` domain, per the card: a lesson belongs to a project.
  //
  // ⚠️ Both arrive `enforced`, and that is not a shortcut — it is this file's
  // own rule. `PLANNED_PERMISSIONS` is empty and `tests/permissions/
  // planDecisionSplit.test.ts` pins it there under the heading "the gate lands
  // in the same change as the key". So the predicates land with them, in
  // `lib/projects/access.ts` (`canViewLessons` / `canManageLessons`) — there is
  // no moment where the catalog advertises a key nothing resolves through.
  'lesson:view': { domain: 'project', enforcement: 'enforced' }, // MOTIR-3336
  'lesson:manage': { domain: 'project', enforcement: 'enforced' }, // MOTIR-3336
  // `enforced` on arrival, like the two above and for this file's own rule:
  // `PLANNED_PERMISSIONS` is empty and pinned there, so the predicate
  // (`canReinforceLessons`, lib/projects/access.ts) lands in the same change.
  'lesson:reinforce': { domain: 'project', enforcement: 'enforced' }, // MOTIR-3553
  'work_item:edit': { domain: 'work_item', enforcement: 'enforced' },
  // `enforced` on arrival, like every key since MOTIR-2356: `PLANNED_PERMISSIONS`
  // is empty and pinned there, so the gates land in the same change — the two
  // service assertions (`archiveWorkItem` / `unarchiveWorkItem`), the two MCP tool
  // rows and the two `/api/v1` declarations all move with it.
  'work_item:archive': { domain: 'work_item', enforcement: 'enforced' }, // MOTIR-3629
  'work_item:delete': { domain: 'work_item', enforcement: 'enforced' }, // MOTIR-2354
  'work_item:triage': { domain: 'work_item', enforcement: 'enforced' }, // MOTIR-2354
  'comment:add': { domain: 'comment', enforcement: 'enforced' },
  'comment:moderate': { domain: 'comment', enforcement: 'enforced' },
  'attachment:create': { domain: 'attachment', enforcement: 'enforced' },
  'attachment:delete_any': { domain: 'attachment', enforcement: 'enforced' },
  'watcher:manage': { domain: 'watcher', enforcement: 'enforced' },
  'approval:decide_any': { domain: 'approval', enforcement: 'enforced' }, // MOTIR-5292
  'approval:view_any': { domain: 'approval', enforcement: 'enforced' }, // MOTIR-5305 · MOTIR-5301
  // Named `planned` by MOTIR-6328, the way `approval:view_any` was for one commit
  // (MOTIR-5305 → MOTIR-5301); each flips to `enforced` in the change that first
  // asserts it — an `enforced` key no gate consults is the grid lie this file's
  // header warns about. `plan:view_any` is consulted by the plan reads' served
  // scope (`planSessionsService`, `plansService.getPlanForReader`, MOTIR-6330).
  'plan:view_any': { domain: 'plan', enforcement: 'enforced' }, // MOTIR-6328 · MOTIR-6330
  // `run:view_any` is consulted by the run reads' served scope and their
  // record-level admit (`dispatchRunService`, MOTIR-6331).
  'run:view_any': { domain: 'run', enforcement: 'enforced' }, // MOTIR-6328 · MOTIR-6331
  // `enforced` on arrival — the gate lands in the same change as the key:
  // `agentInstanceLifecycleService` asserts it on every instance operation.
  'instance:use': { domain: 'instance', enforcement: 'enforced' }, // MOTIR-6872
  // `enforced` on arrival — `pagesService` asserts both through
  // `projectAccessService.assertCanViewPages` / `assertCanEditPages`.
  'page:view': { domain: 'page', enforcement: 'enforced' }, // MOTIR-7277
  'page:edit': { domain: 'page', enforcement: 'enforced' }, // MOTIR-7277
  // `enforced` on arrival — `projectAccessService.assertCanDeletePages` consults
  // it, and the page delete (MOTIR-7421) is its caller.
  'page:delete': { domain: 'page', enforcement: 'enforced' }, // MOTIR-7419
  'public_request:comment': { domain: 'public_request', enforcement: 'enforced' },
  'public_request:submit': { domain: 'public_request', enforcement: 'enforced' },
  'public_request:upvote': { domain: 'public_request', enforcement: 'enforced' },
  'member:manage': { domain: 'member', enforcement: 'enforced' },
  'project:manage_access': { domain: 'member', enforcement: 'enforced' },
  'board:configure': { domain: 'board', enforcement: 'enforced' },
  'sprint:manage': { domain: 'sprint', enforcement: 'enforced' }, // MOTIR-2350
  'automation:manage': { domain: 'workflow', enforcement: 'enforced' },
  'workflow:manage': { domain: 'workflow', enforcement: 'enforced' },
  'component:manage': { domain: 'field', enforcement: 'enforced' },
  'field:manage': { domain: 'field', enforcement: 'enforced' },
  'label:manage': { domain: 'field', enforcement: 'enforced' },
  'estimation:manage': { domain: 'estimation', enforcement: 'enforced' },
  'report:view': { domain: 'report', enforcement: 'enforced' }, // MOTIR-2351
  'saved_filter:manage': { domain: 'report', enforcement: 'enforced' }, // MOTIR-2352
  'saved_filter:manage_any': { domain: 'report', enforcement: 'enforced' }, // MOTIR-5293
  'repository:manage': { domain: 'repository', enforcement: 'enforced' },
  'repository:manage_access': { domain: 'repository', enforcement: 'enforced' },
  'integration:manage': { domain: 'integration', enforcement: 'enforced' }, // MOTIR-5260
  'import:run': { domain: 'import', enforcement: 'enforced' }, // MOTIR-2353
  'ai:configure': { domain: 'ai', enforcement: 'enforced' },
  'ai:plan': { domain: 'ai', enforcement: 'enforced' }, // MOTIR-2355 / -2357 / -2358 / -2359
  'ai:view_plan': { domain: 'ai', enforcement: 'enforced' }, // MOTIR-2363
  'ai:decide_plan': { domain: 'ai', enforcement: 'enforced' }, // MOTIR-3188
  // `enforced` on arrival — `projectAccessService.assertCanDeployApp` consults it.
  'app:deploy': { domain: 'app', enforcement: 'enforced' }, // MOTIR-13483
};

/**
 * The catalog: every permission's descriptor, keyed by permission. Typed
 * `Record<PermissionKey, …>`, so a key added to {@link PERMISSIONS} without a
 * descriptor is a COMPILE error — the totality guarantee, re-asserted at runtime
 * by `tests/permissions/catalog.test.ts` so it survives a type-erasure refactor.
 */
export const PERMISSION_CATALOG: Record<PermissionKey, PermissionDescriptor> = Object.fromEntries(
  PERMISSIONS.map((key) => [
    key,
    {
      key,
      domain: PERMISSION_META[key].domain,
      enforcement: PERMISSION_META[key].enforcement,
      labelKey: `permissions.${permissionSlug(key)}.label`,
      descriptionKey: `permissions.${permissionSlug(key)}.description`,
    } satisfies PermissionDescriptor,
  ]),
) as Record<PermissionKey, PermissionDescriptor>;

/**
 * The keys a held permission CONFERS in addition to itself, applied wherever a
 * grant or a role is RESOLVED (MOTIR-3629).
 *
 * ⚠️ THIS IS NOT A HIERARCHY, AND IT IS NOT A COMPATIBILITY SHIM. An entry
 * belongs here only when the implying key's operation STRICTLY DOMINATES the
 * implied one's on every axis that makes it dangerous — so that withholding the
 * implied key from a holder of the implying one would express nothing a grantor
 * could mean. The one entry says exactly that: `work_item:delete` destroys a
 * whole subtree irreversibly, and refusing its holder the reversible soft-remove
 * of a single row is not a narrower grant, it is an incoherent one.
 *
 * Because it is a statement about the OPERATIONS rather than about old data, it
 * has no sunset: it is equally true of a grant authored tomorrow. That is also
 * what makes it the back-compatibility answer for the archive split
 * (`docs/decisions/token-permissions.md` §10) — every credential and every custom
 * role that could archive before the split can archive after it, with no
 * migration touching a stored row, which is the posture §5 already takes for a
 * legacy scope string and `resolve.ts` takes for a stored role array.
 *
 * ⚠️ ONE PASS, NOT A CLOSURE. {@link withImpliedPermissions} expands the held set
 * once and does not follow an implied key's own implications. With a single entry
 * the two are identical; the choice is stated so a second entry is added
 * deliberately rather than silently gaining transitive reach.
 * `tests/permissions/catalog.test.ts` pins that no implied key is itself an
 * implier, so the day the two would diverge is a red build.
 */
export const PERMISSION_IMPLICATIONS: Partial<Record<PermissionKey, readonly PermissionKey[]>> = {
  'work_item:delete': ['work_item:archive'],
  // MOTIR-7419 — the same shape for pages: a role that may destroy a page may
  // also archive it, which is the only way to reach a deletable page (pages ADR
  // §5/§7 — delete is allowed only from the archive).
  'page:delete': ['page:edit'],
};

/**
 * A held set plus everything {@link PERMISSION_IMPLICATIONS} says it confers.
 *
 * The ONE expansion both resolution seams share — `resolvePermissions`
 * (`lib/permissions/resolve.ts`, for a role or a stored custom-role array) and
 * `expandStoredGrant` (`lib/tokens/grant.ts`, for a token's stored column) — so
 * the grid, the token list and the two dispatch gates cannot disagree about what
 * a grant confers. Returns a new Set; the input is never mutated.
 */
export function withImpliedPermissions(keys: Iterable<PermissionKey>): Set<PermissionKey> {
  const held = new Set<PermissionKey>(keys);
  for (const key of [...held]) {
    for (const implied of PERMISSION_IMPLICATIONS[key] ?? []) held.add(implied);
  }
  return held;
}

/** Membership test usable on an untrusted string (a persisted / posted value). */
export function isPermissionKey(value: unknown): value is PermissionKey {
  return typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value);
}

/** The descriptor for a permission. */
export function permissionDescriptor(key: PermissionKey): PermissionDescriptor {
  return PERMISSION_CATALOG[key];
}

/** Whether a shipped gate consults this key today. */
export function isEnforced(key: PermissionKey): boolean {
  return PERMISSION_CATALOG[key].enforcement === 'enforced';
}

/** The keys a gate consults today — what a user may actually be shown. */
export const ENFORCED_PERMISSIONS: readonly PermissionKey[] = PERMISSIONS.filter(isEnforced);

/**
 * The keys the inventory justified but nothing has wired yet. Named so a test
 * can pin it against the inventory document, and so "the model is fully
 * enforced" has a machine-readable definition: this array is empty.
 *
 * ✅ IT IS EMPTY (MOTIR-2356). It took BOTH stories, as designed — MOTIR-2256's
 * twelve administrative keys and MOTIR-2291's eight member-facing ones — and
 * neither could have emptied it alone. The array stays rather than being deleted:
 * it is the definition, and a future card that adds a key to the catalog before
 * its gate exists SHOULD see it become non-empty again. What is deleted is the
 * scaffolding that counted DOWN to this point — the guard's PENDING and
 * CLAIMED_BUT_UNVERIFIED arms — because a pin at zero is a slot for the next one
 * to creep back into.
 */
export const PLANNED_PERMISSIONS: readonly PermissionKey[] = PERMISSIONS.filter(
  (key) => !isEnforced(key),
);

/**
 * The catalog grouped for rendering — domains in {@link PERMISSION_DOMAINS}
 * order, each carrying its permissions in {@link PERMISSIONS} order. This is the
 * render order the Roles & permissions grid walks, so the grid's grouping is a
 * property of the catalog rather than a decision re-made in a component.
 *
 * ⚠️ RETURNS EVERY KEY, INCLUDING `planned` — and that is deliberate.
 *
 * An earlier revision filtered to `enforced` here, reasoning that a key no gate
 * consults would become a switch controlling nothing. The reasoning is right and
 * the placement was wrong: with 21 of 32 keys planned, filtering meant the
 * Roles & permissions page showed a QUARTER of the model and implied that was
 * all of it — which is precisely the under-description this epic exists to fix.
 * Trading one lie for a larger one.
 *
 * The rule belongs where a switch actually exists. The read-only GRID shows the
 * whole model and marks each row's `enforcement`, so the page is honest about
 * both what the product governs and what is not wired yet. The role EDITOR
 * (MOTIR-2257) is what must never let a `planned` key be toggled.
 *
 * `{ include: 'enforced' }` narrows to the wired keys for a caller that needs
 * only those. Domains left empty by a filter are dropped, so a heading is never
 * drawn with nothing under it.
 *
 * ⚠️ `{ include: <an explicit key set> }` is the third arm (MOTIR-2439), and it
 * takes the set rather than naming it. The Roles & permissions screens draw the
 * ROLE-GATED rows — `ROLE_GATED_PERMISSIONS`, the catalog minus the three
 * level-gated `public_request:*` grants the project's ACCESS LEVEL decides for
 * everyone — because a permission no role can ever be granted would render as a
 * permanent dash against every role, reading as "nobody has this" rather than
 * "roles do not govern this".
 *
 * The set is a PARAMETER and not a named `'role_gated'` arm on purpose: naming it
 * would mean importing `ROLE_GATED_PERMISSIONS` from `lib/permissions/builtinRoles.ts`,
 * and this module is a LEAF with no imports at all — a property
 * `tests/permissions/catalog.test.ts` asserts, so that the catalog loads
 * identically in a server component, a client bundle and a bare test. The caller
 * passing the constant keeps that intact AND keeps the single definition of the
 * role-gated set where the roles live. Filter by the CONSTANT, never by a literal:
 * the set grows, and a hardcoded count would be right only by accident.
 */
export function permissionsByDomain(
  options: { include?: 'enforced' | 'all' | readonly PermissionKey[] } = {},
): { domain: PermissionDomain; permissions: PermissionDescriptor[] }[] {
  const admits = permissionFilter(options.include);
  return PERMISSION_DOMAINS.map((domain) => ({
    domain,
    permissions: PERMISSIONS.map((key) => PERMISSION_CATALOG[key]).filter(
      (descriptor) => descriptor.domain === domain && admits(descriptor),
    ),
  })).filter((group) => group.permissions.length > 0);
}

/** The per-descriptor predicate behind each `include` arm of {@link permissionsByDomain}. */
function permissionFilter(
  include: 'enforced' | 'all' | readonly PermissionKey[] | undefined,
): (descriptor: PermissionDescriptor) => boolean {
  if (include === 'enforced') return (descriptor) => descriptor.enforcement === 'enforced';
  if (Array.isArray(include)) {
    const admitted = new Set<PermissionKey>(include as readonly PermissionKey[]);
    return (descriptor) => admitted.has(descriptor.key);
  }
  return () => true;
}

/** Sort an arbitrary permission collection into canonical catalog order. */
export function sortByCatalogOrder(keys: Iterable<PermissionKey>): PermissionKey[] {
  const held = new Set(keys);
  return PERMISSIONS.filter((key) => held.has(key));
}
