import { z } from 'zod/v4';
import { InvalidRequestError } from '@/lib/api/v1/errors';
import {
  cardReleaseSchema,
  actorRefSchema,
  dependencyEdgesSchema,
  obsolescenceSchema,
  presentDependencyEdges,
  workItemKeySchema,
} from '@/lib/api/v1/workItems/schema';
import { presentCardRelease } from '@/lib/releases/publicRelease';
import type { ReadyContainerDto, ReadyItemDto } from '@/lib/dto/ready';
import { WORK_ITEM_DIFFICULTIES } from '@/lib/issues/difficulty';
import type {
  ExecutorDto,
  WorkItemDependencyEdgesDto,
  WorkItemKindDto,
  WorkItemPriorityDto,
  WorkItemTypeDto,
} from '@/lib/dto/workItems';
import {
  SPRINT_ACTIVE,
  type ReadyContainersFilter,
  type ReadyListFilter,
} from '@/lib/workItems/readyFilter';

// The v1 READY-SET row (Story 11.3 · Subtask 11.3.9 — MOTIR-2066) — the shape
// an external agent loop reads to answer "what can I pick up right now, and what
// does finishing it unblock?".
//
// ── The ORDER is part of the contract ───────────────────────────────────────
// Rows arrive in the DISPATCH rank `(type asc, priority desc, key asc)` —
// leaf-most kinds first, priority breaking the type tie, `key` breaking the
// final tie — so `items[0]` is what an agent should take next. Nothing here
// re-sorts, filters or post-processes the service's result: the endpoint's whole
// value is that an agent loop and the product's own /ready page can never
// disagree about what is ready.
//
// ── What is deliberately NOT on the row ─────────────────────────────────────
//   • `descriptionMd` — populated ONLY for manual rows (the shipped 7.0.3
//     payload-size split: a 50-row page must not ship 50 Markdown bodies). A
//     field that is null for most rows for a reason no client can see is worse
//     than an absent one; `descriptionExcerpt` carries what a list needs, and a
//     client wanting the body reads the item through 11.2's detail endpoint.
//   • `id` — the internal cuid. §7; `key` is the item's public name.
//   • `assignee.avatarUrl` — an avatar URL is a web-app concern; no terminal or
//     script renders one, and neither mirror's minimal shape is needed for it.
//     A client that wants richer user data is asking for a user resource, which
//     v1 deliberately does not have.
//   • `runCommand` / `contextRefs` / `targetRepo` — those live on
//     `ReadyItemDispatchDto`, the payload for Motir's OWN CLI dispatch path.
//     They encode assumptions about a local checkout that a third-party
//     integration does not share, and `runCommand` in particular would freeze
//     the CLI's invocation string as public API. **Reaffirmed by Amendment 10
//     Q2**: a client that needs `targetRepo` reads it from
//     `GET /api/v1/work-items/{key}/dispatch-prompt`, which 11.7 ships.
//
// ⚠️ `sessionBranch` USED TO BE ON THIS LIST TOO, grouped with the three above,
// and **Amendment 17 moved it onto the row as `inheritedSessionBranch`**. The
// grouping was by proximity, not by meaning: the other three describe a local
// checkout, while this one QUALIFIES the readiness the row already asserts —
// ready from `main` and ready on top of unmerged work are materially different
// answers, and a consumer acting on "ready" without knowing which it has opens a
// pull request against a base that does not exist yet. Its CLI-shaped name is
// what hid that, so it arrives here renamed for what it means to a reader of the
// row rather than for what the dispatch path does with it.
//
// ⚠️ `assignee.name` USED TO BE ON THIS LIST, and Amendment 10 Q1 removed it.
// The reason given was "a public API must not acquire a second, accidental user
// resource" — right about what it feared, wrong about what counts as one. An
// EMBEDDED, minimal, read-only actor has no endpoint, no collection, no
// expansion and cannot be queried; it is a field, not a resource. And with
// `assigneeId` alone NO client can render a work-item list showing who owns
// what, because v1 has no user endpoint to resolve an id against — which is
// every integration that draws a table, not one CLI. Both mirrors embed one
// (GitHub `assignees[].login`/`name`, GitLab `assignees[].name`/`username`).
// The rule now applies to every v1 collection row, not just this one.

/** `true` only when `Union` is fully covered by `Covered`; otherwise `never`. */
type AssertTotal<Union, Covered> = [Exclude<Union, Covered>] extends [never] ? true : never;

const READY_KINDS = [
  'epic',
  'story',
  'task',
  'subtask',
  'bug',
] as const satisfies readonly WorkItemKindDto[];
const _kindsTotal: AssertTotal<WorkItemKindDto, (typeof READY_KINDS)[number]> = true;

const READY_PRIORITIES = [
  'lowest',
  'low',
  'medium',
  'high',
  'highest',
] as const satisfies readonly WorkItemPriorityDto[];
const _prioritiesTotal: AssertTotal<WorkItemPriorityDto, (typeof READY_PRIORITIES)[number]> = true;

const READY_TYPES = [
  'code',
  'design',
  'test',
  'content',
  'copy',
  'translate',
  'research',
  'review',
  'verification',
  'decision',
  'choice',
  'deploy',
  'manual',
  'legal',
  'chore',
] as const satisfies readonly WorkItemTypeDto[];
const _typesTotal: AssertTotal<WorkItemTypeDto, (typeof READY_TYPES)[number]> = true;

const READY_EXECUTORS = ['coding_agent', 'human'] as const satisfies readonly ExecutorDto[];
const _executorsTotal: AssertTotal<ExecutorDto, (typeof READY_EXECUTORS)[number]> = true;

void [_kindsTotal, _prioritiesTotal, _typesTotal, _executorsTotal];

// The edge block is DECLARED ONCE, in `lib/api/v1/workItems/schema.ts`, and
// imported here (MOTIR-2236). It used to be a structurally identical private
// copy; when 11.7 put the same block on the work-item collection row and on the
// detail's children, a third copy would have been three places for one shape to
// drift — the same reasoning `workItemLinkSchema` records for `GET …/links` and
// the detail aggregate. For a ready row `blockedBy` is terminal by definition —
// that is what makes it ready — and `blocks` is the payload that matters: what
// finishing this item unblocks, i.e. why it is worth doing first.

/** The v1 ready row. */
export const readyItemSchema = z.object({
  key: workItemKeySchema,
  kind: z.enum(READY_KINDS),
  title: z.string(),
  priority: z.enum(READY_PRIORITIES),
  status: z.object({ key: z.string(), category: z.string() }),
  type: z.enum(READY_TYPES).nullable(),
  executor: z.enum(READY_EXECUTORS).nullable(),
  /** How hard the leaf is to reason about (Story MOTIR-6016); `null` when unset. */
  difficulty: z.enum(WORK_ITEM_DIFFICULTIES).nullable(),
  /**
   * The OBSOLESCENCE mark (Story MOTIR-6574 · MOTIR-6581); `null` when the card is
   * current. The SAME schema instance the work-item resource declares, so the
   * document `$ref`s one `WorkItemObsolescence` component from here too. It does
   * not gate readiness. ADDITIVE under §8.
   */
  obsolescence: obsolescenceSchema.nullable(),
  /** Why the card is marked, in Markdown; `null` when there is no note. */
  obsolescenceNoteMd: z.string().nullable(),
  /** The release the card is in, or `null` (MOTIR-13919). */
  release: cardReleaseSchema.nullable(),
  /**
   * The assignee's id — KEPT alongside `assignee` rather than replaced by it.
   *
   * Removing it would be a §8 violation (a field taken away), and it is the
   * cheaper read for a client that only routes on identity. `assignee.id` and
   * `assigneeId` are the same value; a test asserts they cannot diverge.
   */
  assigneeId: z.string().nullable(),
  /** Who it is assigned to, for a client that renders a name (Amendment 10 Q1). */
  assignee: actorRefSchema.nullable(),
  /** ~200 chars of the description, Markdown stripped to plain text. */
  descriptionExcerpt: z.string().nullable(),
  /**
   * READY RELATIVE TO WHAT: the single session branch this item's dependencies
   * are integrated on, or `null` when it is ready from the trunk (Amendment 17).
   *
   * `blockedBy` says why the item is ready — it is empty. This says what that
   * readiness is measured against, and the two together are the whole answer.
   * Non-null means starting the work means building on code that has not merged.
   */
  inheritedSessionBranch: z.string().nullable(),
  dependencies: dependencyEdgesSchema,
});
export type V1ReadyItem = z.infer<typeof readyItemSchema>;

/**
 * Map one ready row plus its edges to the wire — field by field, never a spread.
 *
 * `edges` comes from the page's BATCHED projection, and is defaulted here only
 * because `noUncheckedIndexedAccess` demands it: `getDependencyEdgesForItems`
 * pre-seeds every requested id, so a miss is unreachable.
 */
export function presentReadyItem(
  item: ReadyItemDto,
  edges: WorkItemDependencyEdgesDto | undefined,
): V1ReadyItem {
  return {
    key: item.key,
    kind: item.kind,
    title: item.title,
    priority: item.priority,
    status: { key: item.status.key, category: item.status.category },
    type: item.type,
    executor: item.executor,
    difficulty: item.difficulty,
    obsolescence: item.obsolescence,
    obsolescenceNoteMd: item.obsolescenceNoteMd,
    release: presentCardRelease(item.release),
    assigneeId: item.assignee?.id ?? null,
    // From the SAME `item.assignee` the id comes from — the service already
    // read it, so this is a mapper widening and not a second query. `avatarUrl`
    // is dropped here rather than in the service (see the header note).
    assignee: item.assignee === null ? null : { id: item.assignee.id, name: item.assignee.name },
    descriptionExcerpt: item.descriptionExcerpt,
    // Resolved for the WHOLE page in one query by the service (MOTIR-2400), so
    // this is a mapper carrying a value and not a per-row readiness computation.
    inheritedSessionBranch: item.inheritedSessionBranch,
    dependencies: presentDependencyEdges(edges),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The query filters
// ─────────────────────────────────────────────────────────────────────────────
//
// The three shipped ready facets, exposed as repeatable query parameters rather
// than a FilterAST: this is not the work-item collection, and `ReadyListFilter`
// is a fixed three-axis shape, not the registry's open field set. Bending the
// AST onto it would promise fields (`lbl`, `cmp`, `text`, dates) the ready read
// cannot narrow by.

// ⚠️ These two vocabularies are derived from the DTO unions declared at the top
// of this file, NOT from the generated Prisma enums (MOTIR-2458).
//
// A generated enum is a runtime VALUE. This file used to open with
//
//   import { WorkItemKind, WorkItemPriority } from '@/generated/prisma/client';
//
// which is visually indistinguishable from importing a type — it reads as a
// type, it sat among a dozen schema imports, and it was used once to build a Set
// of five strings — but it pulled the whole `@prisma/client` runtime into every
// module graph reaching this file. The OpenAPI operation registry reaches this
// file, so three published documentation pages (`/docs/api`,
// `/docs/api/getting-started`, `/docs/api/stability`) shipped a database client
// to render prose and a schema table. Nothing here is data access, which is why
// the 4-layer convention never caught it: it was reaching for a list of five
// words Prisma happens to know.
//
// ⚠️ The statement above is quoted VERBATIM on purpose. It could not be, until
// MOTIR-2461: `tests/helpers/importGraph.ts` did not strip comments, so writing
// down the import this file had just removed re-flagged this file as still
// carrying the client — and the cheapest way past that was to stop documenting
// it, which is the one habit these guards exist to encourage.
//
// `READY_KINDS` / `READY_PRIORITIES` carry the same five values each, already
// assert totality over the DTO union at compile time, and cost nothing at
// runtime. The Prisma enums remain the upstream authority for what those unions
// must contain — `tests/api/v1/ready-filter-vocabulary.test.ts` asserts the two
// agree, from a test where reaching for the client is free.
//
// `import type` is erased and free; the same line without the keyword ships an
// ORM. That is the sharp edge, and the test above is the warning on it.
const KIND_VALUES = new Set<string>(READY_KINDS);
const PRIORITY_VALUES = new Set<string>(READY_PRIORITIES);

const isReadyKind = (value: string): value is WorkItemKindDto => KIND_VALUES.has(value);
const isReadyPriority = (value: string): value is WorkItemPriorityDto => PRIORITY_VALUES.has(value);

/** The literal a caller sends to mean "the UNASSIGNED bucket". */
export const UNASSIGNED = 'none';

/**
 * A `MOTIR-<n>` work-item key, as `?ancestor=` carries it: a project key, a
 * hyphen, a positive integer.
 *
 * Checked HERE, where it costs nothing, because a malformed key is a request
 * the caller can fix from the message alone — the same reasoning
 * `resolveWorkItemKey` records for a malformed path segment ("a 422 before any
 * read"). Whether a WELL-FORMED key names a container in this project is a
 * database question, and belongs to the service (`InvalidReadyFilterError`).
 */
const ANCESTOR_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

/** Normalize an `?ancestor=` key to the canonical upper-case form rows carry. */
const normalizeAncestorKey = (raw: string): string => raw.trim().toUpperCase();

/**
 * The two spellings `?allowSoftBlock=` accepts (MOTIR-6366). Declared once so
 * the parser and the OpenAPI parameter (`lib/api/v1/planning/operations.ts`)
 * name the same vocabulary — a generated client types it as this union.
 */
export const ALLOW_SOFT_BLOCK_VALUES = ['true', 'false'] as const;

/**
 * Read `?kind=&priority=&assigneeId=&ancestor=&sprintId=&allowSoftBlock=` into
 * the shipped `ReadyListFilter`.
 *
 * ⚠️ TWO KINDS OF FACET, and the difference decides how far this function can
 * take each one (MOTIR-3196). `kind` / `priority` / `assigneeId` are
 * VOCABULARIES — closed sets, or a tri-state — so a parser settles them
 * completely and a bad value is a 422 from here. `ancestor` / `sprintId` are
 * REFERENCES: this function checks their SHAPE and stops, because whether a
 * key names an item in this project, or the project has an active sprint at
 * all, cannot be answered without a read. The service answers those and raises
 * `InvalidReadyFilterError`, which the route maps to the SAME
 * `INVALID_READY_FILTER` → 422 — so the two tiers are one contract to a caller
 * and two layers to a maintainer.
 *
 * `assigneeId` is TRI-STATE and the wire form has to preserve all three:
 * ABSENT means any assignee, the literal `none` means the unassigned bucket, and
 * a user id means that user's items. Without the explicit literal a client could
 * not ask for unassigned work at all — an empty `?assigneeId=` is
 * indistinguishable from omitting it.
 *
 * An unknown kind or priority is a 422 rather than being silently dropped: a
 * filter that quietly matches everything is how a client ends up dispatching
 * work it meant to exclude.
 */
export function parseReadyFilters(req: Request): ReadyListFilter {
  const params = new URL(req.url).searchParams;

  // The guards NARROW rather than validate-then-cast: `isReadyKind` is a type
  // predicate, so the accumulated arrays are typed by the same check that
  // rejects an off-vocabulary value. The previous `kinds as WorkItemKind[]` was
  // an unchecked assertion that happened to be true.
  const kinds: WorkItemKindDto[] = [];
  for (const kind of params.getAll('kind')) {
    if (!isReadyKind(kind)) {
      throw new InvalidRequestError('INVALID_READY_FILTER', `Unknown \`kind\`: ${kind}.`);
    }
    kinds.push(kind);
  }

  const priorities: WorkItemPriorityDto[] = [];
  for (const priority of params.getAll('priority')) {
    if (!isReadyPriority(priority)) {
      throw new InvalidRequestError('INVALID_READY_FILTER', `Unknown \`priority\`: ${priority}.`);
    }
    priorities.push(priority);
  }

  const rawAssignee = params.get('assigneeId');

  // REPEATABLE, and an any-of set exactly like `kind` — a caller may legitimately
  // scope one run to two stories, and the single-valued shape that forbids it
  // would have to be widened later. De-duplicated here so the service resolves
  // each key once; the result set is a union either way.
  const ancestorKeys: string[] = [];
  for (const raw of params.getAll('ancestor')) {
    const key = normalizeAncestorKey(raw);
    // An EMPTY value is a wire accident — a shell expanding an unset variable —
    // not a request to scope to nothing, and `assigneeId` already treats one as
    // omitted. Refusing it would fail the common scripted case on something the
    // caller cannot see in their own command line.
    if (key === '') continue;
    if (!ANCESTOR_KEY_PATTERN.test(key)) {
      throw new InvalidRequestError(
        'INVALID_READY_FILTER',
        `Malformed \`ancestor\` key: ${raw}. Expected a work-item key like \`MOTIR-7\`.`,
      );
    }
    if (!ancestorKeys.includes(key)) ancestorKeys.push(key);
  }

  // SINGLE-VALUED: sprint membership is a scalar column, so there is no any-of
  // question to ask. An empty value is treated as omitted, exactly as
  // `assigneeId` treats one — the two are the same wire accident.
  const rawSprint = params.get('sprintId');
  const sprintRef = rawSprint === null || rawSprint.trim() === '' ? null : rawSprint.trim();

  // A BOOLEAN, spelled `true` / `false` and nothing else (MOTIR-6366). Anything
  // else is the same 422 an unknown `kind` is: `?allowSoftBlock=yes` read as
  // "no" would hand the caller the narrower set it asked to widen, silently.
  // Empty is omitted, the same wire accident as an empty `sprintId`.
  const rawSoftBlock = params.get('allowSoftBlock')?.trim() ?? '';
  if (
    rawSoftBlock !== '' &&
    !(ALLOW_SOFT_BLOCK_VALUES as readonly string[]).includes(rawSoftBlock)
  ) {
    throw new InvalidRequestError(
      'INVALID_READY_FILTER',
      `Malformed \`allowSoftBlock\`: ${rawSoftBlock}. Expected \`true\` or \`false\`.`,
    );
  }

  return {
    ...(kinds.length > 0 ? { kinds } : {}),
    ...(priorities.length > 0 ? { priority: priorities } : {}),
    ...(rawAssignee !== null && rawAssignee !== ''
      ? { assigneeId: rawAssignee === UNASSIGNED ? null : rawAssignee }
      : {}),
    ...(ancestorKeys.length > 0 ? { ancestorKeys } : {}),
    ...(sprintRef !== null ? { sprintRef } : {}),
    ...(rawSoftBlock === 'true' ? { allowSoftBlock: true } : {}),
  };
}

/** Re-exported so a caller building a query string has one spelling to reach
 *  for, beside `UNASSIGNED`. The value is declared with the filter shape it
 *  belongs to; this is the same re-export `serverResolve.ts` does for
 *  `DEFAULT_SERVER_URL`. */
export { SPRINT_ACTIVE };

// ─────────────────────────────────────────────────────────────────────────────
// The ready LANES (Story MOTIR-6829 · MOTIR-6832)
// ─────────────────────────────────────────────────────────────────────────────
//
// Three reads over the SAME walk the ready set reads, partitioned the way work
// is run (`lib/workItems/readyFilter.ts` is the one home of the contract):
//
//   • leaves     — `getProjectReadyLeaves`: the ready rows minus BUG WORK, each
//                  naming its runnable CONTAINER (or `null`).
//   • containers — `getProjectReadyContainers`: the runnable containers holding
//                  at least one leaves-lane row — what `motir run <KEY>` runs.
//   • bugs       — `getProjectReadyBugs`: a ready bug, or a ready subtask of one.
//
// The ORDER is again part of the contract: rows are GROUPED by `container ??
// self`, a group ranks by its best member's `(kind, priority, key)`, members keep
// that rank inside it — so `items[0]` of the leaves lane is the flat set's first
// pick unless that pick was bug work. Nothing here re-sorts.

/**
 * A runnable container — a `story`, `task` or `bug` whose every child is
 * childless — and how much of it is ready. Keyed by its public `key`, never its
 * id (§7). The CONTAINERS-lane row, and the group a lane row names.
 */
export const readyContainerSchema = z.object({
  key: workItemKeySchema,
  kind: z.enum(READY_KINDS),
  title: z.string(),
  priority: z.enum(READY_PRIORITIES),
  assigneeId: z.string().nullable(),
  assignee: actorRefSchema.nullable(),
  /** Its rows in the leaves lane — the leaves a parent run would take now. */
  readyLeafCount: z.number().int().nonnegative(),
  /** Every live child, ready or not: "{readyLeafCount} of {childCount} ready". */
  childCount: z.number().int().nonnegative(),
});
export type V1ReadyContainer = z.infer<typeof readyContainerSchema>;

/** A CONTAINERS-lane row: the container with its release. The same container on a row of
 *  another lane is only named there, so it carries none (MOTIR-13919). */
export const readyContainerRowSchema = readyContainerSchema.extend({
  release: cardReleaseSchema.nullable(),
});
export type V1ReadyContainerRow = z.infer<typeof readyContainerRowSchema>;

/**
 * A LANE row: the ready row plus the runnable container it groups under, or
 * `null` when it stands alone. On a row, `readyLeafCount` counts the group's
 * rows in the same read — what the group header says is ready right now.
 */
export const readyLaneItemSchema = readyItemSchema.extend({
  container: readyContainerSchema.nullable(),
});
export type V1ReadyLaneItem = z.infer<typeof readyLaneItemSchema>;

/** A lane row plus its edges — {@link presentReadyItem} and the container ref. */
export function presentReadyLaneItem(
  item: ReadyItemDto,
  edges: WorkItemDependencyEdgesDto | undefined,
): V1ReadyLaneItem {
  const container = item.container ?? null;
  return {
    ...presentReadyItem(item, edges),
    container: container === null ? null : presentReadyContainer(container),
  };
}

/** A containers-lane row, field by field. */
export function presentReadyContainer(row: ReadyContainerDto): V1ReadyContainer {
  return {
    key: row.key,
    kind: row.kind,
    title: row.title,
    priority: row.priority,
    assigneeId: row.assignee?.id ?? null,
    assignee: row.assignee === null ? null : { id: row.assignee.id, name: row.assignee.name },
    readyLeafCount: row.readyLeafCount,
    childCount: row.childCount,
  };
}

export function presentReadyContainerRow(row: ReadyContainerDto): V1ReadyContainerRow {
  return { ...presentReadyContainer(row), release: presentCardRelease(row.release) };
}

/**
 * The leaf-only facets the CONTAINERS lane refuses — a container has no leaf
 * kind, sits beneath no ancestor filter, and is never soft-blocked into view.
 * Refused rather than ignored: a filter that silently matched everything is how
 * a caller dispatches what it meant to exclude.
 */
const CONTAINER_LANE_REFUSED = ['kind', 'ancestor', 'allowSoftBlock'] as const;

/**
 * Read `?priority=&assigneeId=&sprintId=` for the CONTAINERS lane — applied to
 * the CONTAINER, since a container is what that lane hands out. The vocabulary
 * is `parseReadyFilters`' own, so an unknown priority is the same 422.
 */
export function parseReadyContainerFilters(req: Request): ReadyContainersFilter {
  const params = new URL(req.url).searchParams;
  for (const name of CONTAINER_LANE_REFUSED) {
    if (params.getAll(name).some((v) => v.trim() !== '')) {
      throw new InvalidRequestError(
        'INVALID_READY_FILTER',
        `\`${name}\` does not apply to the containers lane.`,
      );
    }
  }
  const { priority, assigneeId, sprintRef } = parseReadyFilters(req);
  return {
    ...(priority ? { priority } : {}),
    ...(assigneeId !== undefined ? { assigneeId } : {}),
    ...(sprintRef ? { sprintRef } : {}),
  };
}
