// The importer PERSIST engine (Story 7.16 · MOTIR-941) — the write-enabled half.
// 4-layer (`motir-core/CLAUDE.md`): a service that turns the SLICE-A classifier's
// verdicts into real work items, entirely THROUGH `workItemsService` + its
// sibling Epic-2 services (labels / comments / links). There is NO second write
// path around the authority, so every imported row obeys the 6.4 permission
// gate, the tenant guard, and validation (the ADR §2 contract).
//
// ── The "one engine" invariant ────────────────────────────────────────────
// The real run is the SLICE-A preview with writes switched ON, NOT a separate
// path: `runImport` calls the IDENTICAL `importEngineService.classifyIssue`
// (resolve → hash → idempotency lookup → CREATE/UPDATE/SKIP) the dry-run
// `preview` calls, then persists per the returned plan. The run can therefore
// never diverge from the preview (ADR §4).
//
// ── Idempotency (ADR §3) ──────────────────────────────────────────────────
// Absent `(project, source, externalId)` mapping → CREATE + record the mapping in
// the SAME transaction, so a work item never exists without one (MOTIR-13897);
// present → UPDATE the mapped work item (re-sync source-owned fields; the
// sourceHash SKIPs an unchanged issue). A re-run creates zero duplicates: the
// per-run status guard rejects a second concurrent run of the SAME import, the
// mapping write locks `FOR UPDATE` + converges concurrent first-inserts on the
// `@@unique(project, source, externalId)` via a P2002 catch.
//
// ── At scale (ADR §1) ─────────────────────────────────────────────────────
// Pages stream from the connector (never all-into-memory) and each issue is its
// OWN short transaction chain — the opposite of one giant tx, so a 10k-issue
// import never holds a single long-lived transaction. A per-issue failure is
// recorded and the run CONTINUES (partial success), never aborts the page/run.
//
// ── Parent + links: a SECOND pass ─────────────────────────────────────────
// A child may be imported before its parent, so parent/link edges resolve in a
// second pass over a compact in-run index (falling back to the persisted map
// for a parent imported in a PRIOR run). The kind-parent matrix is honoured —
// an illegal edge is a surfaced WARNING, never a 500. An issue with a parent or
// links gets its source hash in this pass, so a run cut short before it leaves the
// issue unfinished, and the next run wires it.

import { Prisma } from '@/generated/prisma/client';
import type { Import, ImportSource } from '@/generated/prisma/client';
import { workItemsService } from '@/lib/services/workItemsService';
import { labelsService } from '@/lib/services/labelsService';
import { commentsService } from '@/lib/services/commentsService';
import { commentRepository } from '@/lib/repositories/commentRepository';
import { importRepository } from '@/lib/repositories/importRepository';
import { importedIssueRepository } from '@/lib/repositories/importedIssueRepository';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { relationshipToLink } from '@/lib/workItems/linkRelationships';
import type { RelationshipKind } from '@/lib/dto/workItemLinks';
import { canParent, type IssueType } from '@/lib/issues/parentRules';
import type {
  IssueSourceConnector,
  SourceIssue,
  SourceIssueError,
  SourceIssuePage,
} from '../connectors/types';
import { importEngineService, type ImportEngineDeps } from './importEngineService';
import { incompleteNotes, splitPageErrors } from './importPageErrors';
import { IMPORT_RUN_HEARTBEAT_MS, importRunLeaseCutoff } from './importRunLease';
import type {
  ImportMapping,
  ImportResolveContext,
  ImportPlanRow,
  ResolvedComment,
  ResolvedWorkItemPayload,
} from './types';
import { ImportAlreadyRunningError } from '../errors';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { MarkedCardCannotReopenError } from '@/lib/workItems/errors';

/** Live per-outcome tallies of a run (mirrors the `Import.*Count` columns). */
export interface ImportRunCounts {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

/** One streamed progress event. A per-issue `item` as each is persisted, then a
 *  terminal `summary` with the final counts + status. Consumed by the run
 *  route's streaming response and the vitest assertions. */
export type ImportRunProgress =
  | {
      type: 'item';
      externalId: string;
      plan: ImportPlanRow['plan'];
      /** The work item's identifier (e.g. `MOTIR-42`) on create/update, else null. */
      workItemKey: string | null;
      warnings: string[];
      /** What the source could not give of this issue, which did arrive. Not a
       *  failure; the finished run names these issues. */
      notes?: string[];
      /** Set when this issue FAILED to persist (counted in `failed`). */
      error?: string;
    }
  | { type: 'summary'; counts: ImportRunCounts; status: Import['status'] };

/** How often (in processed issues) the run flushes its live counts to the
 *  `Import` row so `GET /api/import/:id` reflects progress mid-run. A slow run
 *  flushes on its heartbeat as well (`startHeartbeat`). */
const COUNTS_FLUSH_EVERY = 50;

/** A resolved item, indexed by its source externalId for the 2nd pass. */
interface ResolvedRef {
  workItemId: string;
  /** The DESIRED final kind (a subtask whose parent is deferred is CREATED as a
   *  `task`, then restored to `subtask` alongside its parent edge in pass 2). */
  desiredKind: IssueType;
}

/** A pass-2 work item: has a parent and/or links to wire once every item exists. */
interface PendingEdge {
  externalId: string;
  workItemId: string;
  desiredKind: IssueType;
  parentExternalId: string | null;
  links: ResolvedWorkItemPayload['links'];
  /** The finished mapping, recorded once the edges are wired. */
  mapping: IssueMapping;
}

/** One issue's `imported_issue` row. A null `sourceHash` says it is not all in yet. */
interface IssueMapping {
  workspaceId: string;
  projectId: string;
  source: ImportSource;
  externalId: string;
  workItemId: string;
  importId: string;
  sourceHash: string | null;
  commentsMissing: boolean;
}

export interface RunImportParams {
  /** The draft/previewed `Import` row's id (owns source + mapping + counts). */
  importId: string;
  /** The paginated source connector (its `.source` tags the idempotency key). */
  connector: IssueSourceConnector;
  /** The user-confirmed field mapping (from `Import.mapping`). */
  mapping: ImportMapping;
  /** The per-run resolve context (built by `importEngineService.buildResolveContext`). */
  ctx: ImportResolveContext;
  /** Aborted when nobody waits for the run any more. The run then ends at once if
   *  it is waiting for the source, and after the issue in hand if it is writing. */
  signal?: AbortSignal;
}

export const importPersistService = {
  /**
   * Execute an import: stream the connector, persist each issue through
   * `workItemsService`, wire parents/links in a 2nd pass, and record per-issue
   * outcomes on the `Import` row. Yields streamed progress (an event per issue,
   * then a final summary). The SAME `classifyIssue` the dry-run preview uses
   * decides CREATE/UPDATE/SKIP — writes are the only addition.
   *
   * However the run ends, the import leaves `running`: a source that fails part
   * way, or a consumer that stops reading, closes it as `failed` with the counts
   * so far, and the error still reaches the caller. Either way it can run again.
   *
   * `engineDeps` injects the classifier's READ seams (default: the real
   * repositories) so the classify half stays unit-testable; the WRITE half runs
   * against the real services + Postgres (the motir-core test convention).
   */
  async *runImport(
    params: RunImportParams,
    engineDeps: ImportEngineDeps = {},
  ): AsyncGenerator<ImportRunProgress> {
    const { importId, ctx } = params;

    // ── Run-status guard ──────────────────────────────────────────────────
    // Flip draft/previewed/(retryable) → running ATOMICALLY; a second concurrent
    // run of the SAME import (already `running`) is rejected. This is the
    // primary defence against a re-run racing itself into duplicate creates —
    // the per-issue `FOR UPDATE` + `@@unique` cover the rarer cross-import race.
    // A `running` row whose process died is claimable again (`importRunLease`).
    const claimed = await withWorkspaceServiceContext(ctx.workspaceId, (tx) =>
      importRepository.claimForRun(importId, importRunLeaseCutoff(), tx),
    );
    if (!claimed) throw new ImportAlreadyRunningError(importId);

    const counts: ImportRunCounts = { created: 0, updated: 0, skipped: 0, failed: 0 };
    let status: Import['status'] = 'failed';
    let closed = false;
    try {
      const written = yield* persistAllIssues(params, engineDeps, counts);

      // ── Finalise the run status + counts ────────────────────────────────
      // `written` counts every issue whose work item was written, also one that failed
      // afterwards: an import that left work items behind did not simply fail.
      status =
        counts.failed === 0
          ? 'succeeded'
          : written + counts.skipped > 0
            ? 'partially_failed'
            : 'failed';
      await writeRun(importId, ctx.workspaceId, counts, status);
      closed = true;
    } finally {
      // The run was cut short: the source threw, or the consumer stopped reading.
      if (!closed) await closeUnfinishedRun(importId, ctx.workspaceId, counts);
    }
    yield { type: 'summary', counts, status };
  },
};

/** Both passes of a run: every issue, then the edges between them. Tallies into
 *  the caller's `counts`, so what was done is known however the passes end. */
async function* persistAllIssues(
  params: RunImportParams,
  engineDeps: ImportEngineDeps,
  counts: ImportRunCounts,
): AsyncGenerator<ImportRunProgress, number> {
  const { importId, connector, mapping, ctx, signal } = params;
  const source = connector.source as ImportSource;
  const svcCtx: ServiceContext = { userId: ctx.importingUserId, workspaceId: ctx.workspaceId };
  const heartbeat = startHeartbeat(importId, ctx.workspaceId, counts);

  const resolved = new Map<string, ResolvedRef>();
  const pending = new Map<string, PendingEdge>();
  const failed = new Set<string>();
  let processed = 0;

  // ── Pass 1 — create/update every issue (no parent edges yet) ──────────
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  for (;;) {
    const page: SourceIssuePage = await heartbeat.during(connector.listIssues(cursor), signal);
    const { unread, notes } = splitPageErrors(page);
    for (const issue of page.issues) {
      signal?.throwIfAborted();
      const item = await persistOnePass1(
        issue,
        notes.get(issue.externalId),
        { source, mapping, ctx, svcCtx, importId },
        engineDeps,
        resolved,
        pending,
        counts,
      );
      if (item.error !== undefined) failed.add(issue.externalId);
      yield item;
      if (++processed % COUNTS_FLUSH_EVERY === 0) await heartbeat.beat();
      else await heartbeat.beatIfDue();
    }
    // An issue the source could not give surfaces as a failed issue too — the
    // same ones the preview listed as unread.
    for (const e of unread) {
      counts.failed += 1;
      if (e.externalId) failed.add(e.externalId);
      yield {
        type: 'item',
        externalId: e.externalId ?? '(unknown)',
        plan: 'create',
        workItemKey: null,
        warnings: [],
        error: e.message,
      };
    }
    if (page.nextCursor === null || seenCursors.has(page.nextCursor)) break;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  // ── Pass 2 — wire parents + relationship links now every item exists ──
  for (const edge of pending.values()) {
    signal?.throwIfAborted();
    const warnings = await wireEdges(edge, { source, ctx, svcCtx }, resolved);
    // An issue whose parent or link target failed in this run stays unfinished: the
    // retry that brings the other one in has to wire it.
    const targets = [edge.parentExternalId, ...edge.links.map((l) => l.targetExternalId)];
    if (!targets.some((id) => id !== null && failed.has(id) && !resolved.has(id))) {
      await upsertMappingSafely(edge.mapping);
    }
    await heartbeat.beatIfDue();
    if (warnings.length > 0) {
      yield {
        type: 'item',
        externalId: edge.externalId,
        plan: 'update',
        workItemKey: null,
        warnings,
      };
    }
  }
  return resolved.size;
}

/** Persist ONE issue (pass 1): classify (identical to preview) → CREATE / UPDATE
 *  / SKIP through `workItemsService`, apply status + labels + comments, record
 *  the idempotency mapping, and index the item for the 2nd pass. Any failure is
 *  captured per-issue (counted, surfaced) and the run continues. */
async function persistOnePass1(
  issue: SourceIssue,
  sourceNotes: SourceIssueError[] | undefined,
  env: {
    source: ImportSource;
    mapping: ImportMapping;
    ctx: ImportResolveContext;
    svcCtx: ServiceContext;
    importId: string;
  },
  engineDeps: ImportEngineDeps,
  resolved: Map<string, ResolvedRef>,
  pending: Map<string, PendingEdge>,
  counts: ImportRunCounts,
): Promise<Extract<ImportRunProgress, { type: 'item' }>> {
  const { source, mapping, ctx, svcCtx, importId } = env;
  try {
    // The SHARED classifier — the exact call the dry-run preview makes.
    const row = await importEngineService.classifyIssue(source, issue, mapping, ctx, engineDeps);
    const { plan, payload } = row;
    const incomplete = incompleteNotes(sourceNotes, row);
    const notes = incomplete.length > 0 ? { notes: incomplete } : {};

    if (plan === 'skip') {
      counts.skipped += 1;
      return {
        type: 'item',
        externalId: issue.externalId,
        plan,
        workItemKey: row.existingWorkItemId,
        warnings: row.warnings,
        ...notes,
      };
    }

    const desiredKind = payload.kind;
    // A subtask MUST have a parent (parentRules `TYPES_REQUIRING_PARENT`), but a
    // parent may be imported LATER — so create a deferred-parent subtask as a
    // parent-legal `task` and restore its kind alongside the edge in pass 2.
    // (A subtask is a leaf, never a legal parent, so a downgraded item is never
    // someone's parent in a valid tree — pass 2 has no ordering hazard.)
    const deferParent = payload.parentExternalId !== null;
    const createKind: IssueType = desiredKind === 'subtask' && deferParent ? 'task' : desiredKind;

    let workItemId: string;
    let workItemKey: string;
    if (plan === 'create') {
      const created = await workItemsService.createWorkItem(
        {
          projectId: ctx.projectId,
          kind: createKind,
          title: payload.title,
          descriptionMd: payload.descriptionMd,
          priority: payload.priority,
          assigneeId: payload.assigneeId,
          // Motir cannot vouch for the language an imported issue was written
          // in, so its text records none (Story MOTIR-7731 · MOTIR-8097).
          languageRecording: 'unrecorded',
          // reporterId is NOT settable on create (forced to the importing user);
          // the source reporter is preserved via an attribution note below (the
          // ADR §Consequences #2 degraded fallback).
        },
        svcCtx,
        {
          // The mapping commits WITH the work item, so a run that fails at any later
          // write is retried onto this item instead of creating another
          // (MOTIR-13897). No source hash yet: the issue is not fully imported, and
          // a null hash never classifies as unchanged.
          inTransaction: async (item, tx) => {
            await importedIssueRepository.upsert(
              {
                workspaceId: ctx.workspaceId,
                projectId: ctx.projectId,
                source,
                externalId: issue.externalId,
                workItemId: item.id,
                importId,
                sourceHash: null,
                commentsMissing:
                  payload.comments.length > 0 || (issue.commentsUnavailable ?? false),
              },
              tx,
            );
          },
        },
      );
      workItemId = created.id;
      workItemKey = created.identifier;
    } else {
      // UPDATE (re-run) — re-sync the source-owned scalar fields on the mapped
      // item. Kind + parent are re-synced in pass 2 (uniform with create);
      // Motir-local-only fields (local comments, links, estimate) are never
      // touched (ADR §3 update policy).
      workItemId = row.existingWorkItemId as string;
      const updated = await workItemsService.updateWorkItem(
        workItemId,
        {
          title: payload.title,
          descriptionMd: payload.descriptionMd,
          priority: payload.priority,
          assigneeId: payload.assigneeId,
          // A re-synced body is still imported text: it records no language.
          languageRecording: 'unrecorded',
        },
        svcCtx,
      );
      workItemKey = updated.identifier;
    }
    // Indexed now, not at the end: the work item is there for its children to go
    // under even when one of the writes below fails.
    resolved.set(issue.externalId, { workItemId, desiredKind });

    // Status (ADR §Consequences #1): apply the mapped status through the
    // import/system status path — reaches a done-category status so a closed
    // source issue lands closed. A no-op when it already matches.
    // ⚠️ A card a person has since MARKED obsolete (MOTIR-6672 · MOTIR-6681) stays
    // finished: a re-sync whose source reopened it would move it out of the done
    // category, which the mark refuses even for this system write. The re-sync is
    // not a failure — every other field was applied — so the status is left
    // unapplied and the item says why.
    const statusWarnings: string[] = [];
    if (payload.statusKey) {
      try {
        await workItemsService.setImportedStatus(workItemId, payload.statusKey, svcCtx);
      } catch (err) {
        if (!(err instanceof MarkedCardCannotReopenError)) throw err;
        statusWarnings.push(
          `Status "${payload.statusKey}" not applied: ${err.message} The work item keeps its status.`,
        );
      }
    }

    // Labels — find-or-create by name (setLabels replaces the source-label set,
    // a source-owned field on re-run).
    if (payload.labels.length > 0) {
      await labelsService.setLabels(workItemId, payload.labels, svcCtx);
    }

    const commentWarnings = await importComments(workItemId, row, svcCtx);

    // Attachments — recorded as a warning: fetching source bytes needs the
    // connector's per-source auth scope (MOTIR-943), out of this slice's scope.
    const attachmentWarnings =
      payload.attachments.length > 0
        ? [`${payload.attachments.length} source attachment(s) not imported (needs source auth)`]
        : [];

    // Reporter attribution (degraded fallback) — the source reporter is captured
    // in a warning when it couldn't be preserved as the Motir reporter.
    const reporterWarnings =
      payload.reporterEmail && !payload.reporterId
        ? [`reporter ${payload.reporterEmail} preserved as the importing user (unmatched)`]
        : [];

    // Complete the idempotency mapping (locked + P2002-converged). The source hash
    // says the issue is fully imported, so one with edges gets it in pass 2.
    const finished: IssueMapping = {
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      source,
      externalId: issue.externalId,
      workItemId,
      importId,
      sourceHash: row.sourceHash,
      // Stays set until a run brings comments: an empty list on a later run does
      // not prove the source has none.
      commentsMissing:
        plan === 'create'
          ? (issue.commentsUnavailable ?? false)
          : row.commentsMissing && payload.comments.length === 0,
    };
    const hasEdges = payload.parentExternalId !== null || payload.links.length > 0;
    await upsertMappingSafely(hasEdges ? { ...finished, sourceHash: null } : finished);
    if (hasEdges) {
      pending.set(issue.externalId, {
        externalId: issue.externalId,
        workItemId,
        desiredKind,
        parentExternalId: payload.parentExternalId,
        links: payload.links,
        mapping: finished,
      });
    }

    // Counted only once every write is in, so a failed issue is counted once.
    if (plan === 'create') counts.created += 1;
    else counts.updated += 1;
    return {
      type: 'item',
      externalId: issue.externalId,
      plan,
      workItemKey,
      warnings: [
        ...row.warnings,
        ...statusWarnings,
        ...commentWarnings,
        ...attachmentWarnings,
        ...reporterWarnings,
      ],
      ...notes,
    };
  } catch (err) {
    // Per-issue partial failure — record it, keep the rest of the run going.
    counts.failed += 1;
    return {
      type: 'item',
      externalId: issue.externalId,
      plan: 'create',
      workItemKey: null,
      warnings: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Pass 2 for ONE item: resolve its parent edge (kind-parent matrix honoured;
 *  illegal / unresolved → warning) and its relationship links. Returns the
 *  warnings surfaced. Never throws — a bad edge is a warning, not a 500. */
async function wireEdges(
  edge: PendingEdge,
  env: { source: ImportSource; ctx: ImportResolveContext; svcCtx: ServiceContext },
  resolved: Map<string, ResolvedRef>,
): Promise<string[]> {
  const { source, ctx, svcCtx } = env;
  const warnings: string[] = [];

  // ── Parent edge ─────────────────────────────────────────────────────────
  if (edge.parentExternalId !== null) {
    const parent = await resolveRef(edge.parentExternalId, source, ctx, resolved);
    if (!parent) {
      warnings.push(
        `parent "${edge.parentExternalId}" of "${edge.externalId}" was not imported — left top-level`,
      );
      // A subtask with no resolvable parent stays the `task` it was created as.
    } else if (!canParent(parent.desiredKind, edge.desiredKind)) {
      warnings.push(
        `"${parent.desiredKind}" cannot parent "${edge.desiredKind}" — parent edge of "${edge.externalId}" dropped`,
      );
    } else {
      try {
        await workItemsService.updateWorkItem(
          edge.workItemId,
          { parentId: parent.workItemId, kind: edge.desiredKind },
          svcCtx,
        );
      } catch (err) {
        warnings.push(
          `could not set parent of "${edge.externalId}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ── Relationship links ────────────────────────────────────────────────────
  for (const link of edge.links) {
    const target = await resolveRef(link.targetExternalId, source, ctx, resolved);
    if (!target) {
      warnings.push(`link target "${link.targetExternalId}" of "${edge.externalId}" not imported`);
      continue;
    }
    const relationship = sourceLinkToRelationship(link.type);
    const directed = relationshipToLink(relationship, edge.workItemId, target.workItemId);
    try {
      await workItemsService.linkWorkItems(directed, svcCtx);
    } catch (err) {
      // A duplicate / illegal link is a warning, never fatal.
      warnings.push(
        `link "${link.type}" → "${link.targetExternalId}" skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return warnings;
}

/** Resolve a source externalId to a Motir work item — this run's index first,
 *  then the PERSISTED map (a parent imported in a PRIOR run). */
async function resolveRef(
  externalId: string,
  source: ImportSource,
  ctx: ImportResolveContext,
  resolved: Map<string, ResolvedRef>,
): Promise<ResolvedRef | null> {
  const inRun = resolved.get(externalId);
  if (inRun) return inRun;
  return withWorkspaceServiceContext(ctx.workspaceId, async (tx) => {
    const mapped = await importedIssueRepository.findBySourceId(
      ctx.projectId,
      source,
      externalId,
      tx,
    );
    const item = mapped && (await workItemRepository.findById(mapped.workItemId, tx));
    return item ? { workItemId: item.id, desiredKind: item.kind } : null;
  });
}

/** Upsert the `(project, source, externalId) → work_item` mapping under a row
 *  lock, converging a concurrent first-insert race on the `@@unique` via a
 *  single P2002-retry (the row then exists → the upsert takes its UPDATE arm).
 *  The lock-before-read-derived-update rule (`notes.html` #35). */
async function upsertMappingSafely(input: IssueMapping): Promise<void> {
  const write = () =>
    withWorkspaceServiceContext(input.workspaceId, async (tx) => {
      await importedIssueRepository.lockBySourceId(
        input.projectId,
        input.source,
        input.externalId,
        tx,
      );
      await importedIssueRepository.upsert(input, tx);
    });
  try {
    await write();
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      await write(); // the row now exists — the upsert converges on UPDATE.
      return;
    }
    throw err;
  }
}

/** Map a source link's raw type token to a Motir relationship (default
 *  `relates_to` — the safe, always-legal relationship). */
function sourceLinkToRelationship(type: string): RelationshipKind {
  const t = type
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (t === 'blocks' || t === 'is_blocking') return 'blocks';
  if (t === 'blocked_by' || t === 'is_blocked_by') return 'blocked_by';
  if (t === 'duplicates' || t === 'duplicate') return 'duplicates';
  if (t === 'clones' || t === 'clone') return 'clones';
  return 'relates_to';
}

/** Import an issue's source comments ONCE — on CREATE, or on a re-run while the
 *  issue is still marked `commentsMissing`: the source could not give them
 *  (MOTIR-13886), or the run that created it failed before they were all in
 *  (MOTIR-13897). Any other re-run leaves them alone: re-importing would duplicate,
 *  and appending new ones needs comment provenance not modelled yet. Author +
 *  timestamp are preserved via an in-body attribution line (ADR §Consequences #3
 *  degraded fallback — `addComment` forces the importing user + now()). Returns
 *  the warnings. */
async function importComments(
  workItemId: string,
  row: ImportPlanRow,
  svcCtx: ServiceContext,
): Promise<string[]> {
  const bodies = row.payload.comments.map(commentWithAttribution);
  if (bodies.length === 0) return [];
  if (row.plan !== 'create' && !row.commentsMissing) {
    return ['source comments are imported once, on first import — not re-synced'];
  }
  // A run that stopped half way through these comments left some behind and the
  // issue still marked, so add only the ones that are not there. Matched one for
  // one, because a source can hold the same comment twice.
  const present =
    row.plan === 'create'
      ? []
      : await withWorkspaceServiceContext(svcCtx.workspaceId, (tx) =>
          commentRepository.listBodiesByWorkItem(workItemId, tx),
        );
  for (const bodyMd of bodies) {
    const at = present.indexOf(bodyMd);
    if (at >= 0) present.splice(at, 1);
    else await commentsService.addComment(workItemId, { bodyMd }, svcCtx);
  }
  return [];
}

/** Prefix an imported comment with a source-author/timestamp attribution line —
 *  the ADR §Consequences #3 degraded fallback (`addComment` forces the importing
 *  user + `now()`, so the original is captured in the body). */
function commentWithAttribution(c: ResolvedComment): string {
  const who = c.authorName ?? c.authorEmail ?? 'unknown';
  const when = c.createdAt ? ` on ${c.createdAt}` : '';
  return `_Imported comment — originally by ${who}${when}_\n\n${c.body}`;
}

/** Write a run's counts, and its status once it has one. Every write renews the
 *  row's `updatedAt`, which is what keeps the run's claim (`importRunLease`). */
async function writeRun(
  importId: string,
  workspaceId: string,
  counts: ImportRunCounts,
  status?: Import['status'],
): Promise<void> {
  await withWorkspaceServiceContext(workspaceId, (tx) =>
    importRepository.update(
      importId,
      {
        status,
        createdCount: counts.created,
        updatedCount: counts.updated,
        skippedCount: counts.skipped,
        failedCount: counts.failed,
      },
      tx,
    ),
  );
}

/** Close a run that was cut short. It is `failed` whatever it had already
 *  imported, never `partially_failed`: that status says the whole source was read,
 *  and the migrate wizard takes it as a finished import. A close that cannot be
 *  written is logged, so the error that ended the run is the one that leaves; the
 *  lease then frees the row. */
async function closeUnfinishedRun(
  importId: string,
  workspaceId: string,
  counts: ImportRunCounts,
): Promise<void> {
  try {
    await writeRun(importId, workspaceId, counts, 'failed');
  } catch (err) {
    console.error('[importPersistService] could not close an unfinished import', { importId, err });
  }
}

/** Rejects with the signal's reason once it is aborted. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** Renews a live run's row and flushes its counts (mid-run progress for
 *  `GET /:id`). A beat that cannot be written never ends the run. */
function startHeartbeat(importId: string, workspaceId: string, counts: ImportRunCounts) {
  let lastBeatAt = Date.now();
  const beat = async (): Promise<void> => {
    lastBeatAt = Date.now();
    try {
      await writeRun(importId, workspaceId, counts);
    } catch (err) {
      console.error('[importPersistService] could not renew a running import', { importId, err });
    }
  };
  return {
    beat,
    /** Between issues: beat once the last one is a heartbeat old. */
    beatIfDue: async (): Promise<void> => {
      if (Date.now() - lastBeatAt >= IMPORT_RUN_HEARTBEAT_MS) await beat();
    },
    /** While the source is asked for a page, which its retries can make long. An
     *  abort ends the wait: a page still on its way has written nothing. */
    during: async <T>(work: Promise<T>, signal?: AbortSignal): Promise<T> => {
      let beating = Promise.resolve();
      const timer = setInterval(() => (beating = beat()), IMPORT_RUN_HEARTBEAT_MS);
      try {
        return await (signal ? Promise.race([work, aborted(signal)]) : work);
      } finally {
        clearInterval(timer);
        // A late beat must not write its older counts over newer ones.
        await beating;
      }
    },
  };
}
