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
// an illegal edge is a surfaced WARNING, never a 500.
//
// ── A run can be cut short anywhere (MOTIR-13898) ─────────────────────────
// A run is a background job, so a deploy can end the process and the job engine
// starts the handler again from the top. Four things on the rows make that safe:
//   • the RUN FENCE (`Import.runId` + `runOwner`): a pass writes its import only
//     while it owns the run, and ends at the next issue once it does not;
//   • `ImportedIssue.runId` + `runPlan`: an issue this run already brought in is
//     counted as it was, not written again;
//   • `ImportedIssue.edgesPending`: pass 2 still owes this issue its parent and
//     links, so the next pass, or the next run, wires them. It stays set when the
//     parent or a link target failed in the run and has no work item yet;
//   • `ImportedIssue.parentWired`: a run that comes back for an owed link leaves the
//     parent alone once it was wired.
//
// ── A parent a person set stays (MOTIR-13943) ─────────────────────────────
// `ImportedIssue.parentBeforeId` is the parent the import itself last gave the issue.
// When the issue has another one, a person set it, so an update keeps it and warns.

import { Prisma } from '@/generated/prisma/client';
import type { Import, ImportedIssue, ImportSource } from '@/generated/prisma/client';
import { workItemsService } from '@/lib/services/workItemsService';
import { labelsService } from '@/lib/services/labelsService';
import { commentsService } from '@/lib/services/commentsService';
import { commentRepository } from '@/lib/repositories/commentRepository';
import { importRepository, type ImportRunFence } from '@/lib/repositories/importRepository';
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
import { IMPORT_RUN_HEARTBEAT_MS, IMPORT_RUN_PROGRESS_MS } from './importRunLease';
import type {
  ImportMapping,
  ImportResolveContext,
  ImportPlanRow,
  ResolvedComment,
  ResolvedWorkItemPayload,
} from './types';
import type { ImportRunProgressRecord } from '@/lib/dto/import';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { MarkedCardCannotReopenError } from '@/lib/workItems/errors';

/** Live per-outcome tallies of a run (mirrors the `Import.*Count` columns). */
export interface ImportRunCounts {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

/** One progress event. A per-issue `item` as each is persisted, then a terminal
 *  `summary` with the final counts + status. A run another pass took over ends
 *  without a summary: its end is that pass's to report. */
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

/** How many of the last issues the run screen's log shows. */
const LOG_WINDOW = 40;

export type ImportRunItem = Extract<ImportRunProgress, { type: 'item' }>;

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
  /** The parent (work item id) the import itself last gave the issue. */
  parentBeforeId: string | null;
  links: ResolvedWorkItemPayload['links'];
}

export interface RunImportParams {
  /** The claimed `Import` row's id (owns source + mapping + counts). */
  importId: string;
  /** The run, and the pass of it that this call is. */
  run: ImportRunPass;
  /** The paginated source connector (its `.source` tags the idempotency key). */
  connector: IssueSourceConnector;
  /** The user-confirmed field mapping (from `Import.mapping`). */
  mapping: ImportMapping;
  /** The per-run resolve context (built by `importEngineService.buildResolveContext`). */
  ctx: ImportResolveContext;
}

export interface ImportRunPass extends ImportRunFence {
  /** The issues an earlier pass of this run had counted. The counts a screen
   *  shows do not go below them while this pass goes over the same issues. */
  processedBefore: number;
}

/** Why a run ended before its last issue. */
type Interruption = 'stopped' | 'superseded';

export const importPersistService = {
  /**
   * Execute an import: stream the connector, persist each issue through
   * `workItemsService`, wire parents/links in a 2nd pass, and record per-issue
   * outcomes on the `Import` row. Yields streamed progress (an event per issue,
   * then a final summary). The SAME `classifyIssue` the dry-run preview uses
   * decides CREATE/UPDATE/SKIP — writes are the only addition.
   *
   * The caller has claimed the import (`importService.startRun`) and taken the run
   * (`importRepository.takeRun`).
   *
   * However the run ends, the import leaves `running`: a source that fails part
   * way, or a consumer that stops reading, closes it as `failed` with the counts
   * so far, and the error still reaches the caller; a person's stop closes it as
   * `stopped`. Either way it can run again. The one run that closes nothing is the
   * one another pass took over.
   *
   * `engineDeps` injects the classifier's READ seams (default: the real
   * repositories) so the classify half stays unit-testable; the WRITE half runs
   * against the real services + Postgres (the motir-core test convention).
   */
  async *runImport(
    params: RunImportParams,
    engineDeps: ImportEngineDeps = {},
  ): AsyncGenerator<ImportRunProgress> {
    const { importId, ctx, run } = params;
    const report = startReport(importId, ctx.workspaceId, run);
    const { counts } = report;
    const resolved = new Map<string, ResolvedRef>();
    let status: Import['status'] = 'failed';
    let errorCode = 'UNKNOWN';
    let closed = false;
    try {
      const interruption = yield* persistAllIssues(params, engineDeps, report, resolved);
      if (interruption === 'superseded') {
        closed = true;
        return;
      }

      // ── Finalise the run status + counts ────────────────────────────────
      if (interruption === 'stopped') status = 'stopped';
      else if (counts.failed === 0) status = 'succeeded';
      // Every issue that has a work item, also one that failed after it was written: an
      // import that left work items behind did not simply fail.
      else if (resolved.size > 0) status = 'partially_failed';
      await report.close(status, null);
      closed = true;
    } catch (err) {
      errorCode = errorCodeOf(err);
      throw err;
    } finally {
      // The run was cut short: the source threw, or the consumer stopped reading.
      if (!closed) await closeUnfinished(report, importId, errorCode);
    }
    yield { type: 'summary', counts, status };
  },

  /** Close a run that could not begin (its source is no longer connected). */
  async failRun(
    importId: string,
    workspaceId: string,
    run: ImportRunPass,
    err: unknown,
  ): Promise<void> {
    await closeUnfinished(startReport(importId, workspaceId, run), importId, errorCodeOf(err));
  },
};

/** The stable code of a typed error, which is what the run screen branches on. */
function errorCodeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

/** Both passes of a run: every issue, then the edges between them. Tallies into
 *  the report's `counts`, so what was done is known however the passes end. */
async function* persistAllIssues(
  params: RunImportParams,
  engineDeps: ImportEngineDeps,
  report: RunReport,
  resolved: Map<string, ResolvedRef>,
): AsyncGenerator<ImportRunProgress, Interruption | null> {
  const { importId, connector, mapping, ctx, run } = params;
  const source = connector.source as ImportSource;
  const svcCtx: ServiceContext = { userId: ctx.importingUserId, workspaceId: ctx.workspaceId };
  const { counts } = report;

  const pending = new Map<string, PendingEdge>();
  const failed = new Set<string>();

  // ── Pass 1 — create/update every issue (no parent edges yet) ──────────
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  for (;;) {
    const atPage = await report.interruption();
    if (atPage) return atPage;
    const page = await report.awaitPage(connector.listIssues(cursor));
    if (typeof page === 'string') return page;
    const { unread, notes } = splitPageErrors(page);
    for (const issue of page.issues) {
      const interrupted = await report.interruption();
      if (interrupted) return interrupted;
      const item = await persistOnePass1(
        issue,
        notes.get(issue.externalId),
        { source, mapping, ctx, svcCtx, importId, runId: run.runId },
        engineDeps,
        resolved,
        pending,
        counts,
      );
      if (item.error !== undefined) failed.add(issue.externalId);
      report.record(item);
      yield item;
      await report.writeIfDue();
    }
    // An issue the source could not give surfaces as a failed issue too — the
    // same ones the preview listed as unread.
    for (const e of unread) {
      counts.failed += 1;
      if (e.externalId) failed.add(e.externalId);
      const item: ImportRunItem = {
        type: 'item',
        externalId: e.externalId ?? '(unknown)',
        plan: 'create',
        workItemKey: null,
        warnings: [],
        error: e.message,
      };
      report.record(item);
      yield item;
    }
    if (page.nextCursor === null || seenCursors.has(page.nextCursor)) break;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  // ── Pass 2 — wire parents + relationship links now every item exists ──
  for (const edge of pending.values()) {
    const interrupted = await report.interruption();
    if (interrupted) return interrupted;
    const { warnings, missing, parentWired, parentBeforeId } = await wireEdges(
      edge,
      { source, ctx, svcCtx },
      resolved,
    );
    // One that failed in this run and has no work item is still owed: the retry that
    // brings it in wires it. One an earlier run imported was found, so it is not.
    const owed = missing.filter((id) => failed.has(id));
    await withWorkspaceServiceContext(ctx.workspaceId, (tx) =>
      importedIssueRepository.recordEdges(
        { projectId: ctx.projectId, source, externalId: edge.externalId },
        { edgesPending: owed.length > 0, parentWired, parentBeforeId },
        tx,
      ),
    );
    await report.writeIfDue();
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
  return null;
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
    runId: string;
  },
  engineDeps: ImportEngineDeps,
  resolved: Map<string, ResolvedRef>,
  pending: Map<string, PendingEdge>,
  counts: ImportRunCounts,
): Promise<ImportRunItem> {
  const { source, mapping, ctx, svcCtx, importId, runId } = env;
  try {
    // The SHARED classifier — the exact call the dry-run preview makes.
    const row = await importEngineService.classifyIssue(source, issue, mapping, ctx, engineDeps);
    const { plan, payload } = row;
    const desiredKind = payload.kind;
    const hasEdges = payload.parentExternalId !== null || payload.links.length > 0;
    const index = (
      workItemId: string,
      owes: Pick<ImportedIssue, 'edgesPending' | 'parentWired' | 'parentBeforeId'>,
    ): void => {
      resolved.set(issue.externalId, { workItemId, desiredKind });
      if (!hasEdges || !owes.edgesPending) return;
      pending.set(issue.externalId, {
        externalId: issue.externalId,
        workItemId,
        desiredKind,
        parentExternalId: owes.parentWired ? null : payload.parentExternalId,
        parentBeforeId: owes.parentBeforeId,
        links: payload.links,
      });
    };
    const incomplete = incompleteNotes(sourceNotes, row);
    const notes = incomplete.length > 0 ? { notes: incomplete } : {};

    const mapped = await withWorkspaceServiceContext(ctx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(ctx.projectId, source, issue.externalId, tx),
    );
    // A source can list an issue twice; only an EARLIER pass's outcome is repeated.
    const earlier = mapped && !resolved.has(issue.externalId) ? outcomeInRun(mapped, runId) : null;
    const outcome = earlier ?? plan;
    // Nothing to write: unchanged in the source, or an earlier pass of this run
    // brought it in, all of it (a null hash says it did not finish the issue). The
    // parent and links a cut-short run left are still owed.
    if (mapped && (plan === 'skip' || (outcome !== plan && mapped.sourceHash !== null))) {
      index(mapped.workItemId, mapped);
      if (outcome === 'create') counts.created += 1;
      else if (outcome === 'update') counts.updated += 1;
      else counts.skipped += 1;
      return {
        type: 'item',
        externalId: issue.externalId,
        plan: outcome,
        workItemKey: mapped.workItemId,
        warnings: row.warnings,
        ...notes,
      };
    }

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
                runId,
                runPlan: 'create',
                edgesPending: hasEdges,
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
    // Not the parent the issue has now: a person can have set that one.
    const parentBeforeId = mapped?.parentBeforeId ?? null;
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

    // Complete the idempotency mapping (locked + P2002-converged): the source hash
    // says all but the edges is in, and `edgesPending` says whether those are owed.
    await upsertMappingSafely({
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      source,
      externalId: issue.externalId,
      workItemId,
      importId,
      sourceHash: row.sourceHash,
      runId,
      runPlan: outcome === 'create' ? 'create' : 'update',
      edgesPending: hasEdges,
      parentBeforeId,
      // Stays set until a run brings comments: an empty list on a later run does
      // not prove the source has none.
      commentsMissing:
        plan === 'create'
          ? (issue.commentsUnavailable ?? false)
          : row.commentsMissing && payload.comments.length === 0,
    });
    index(workItemId, { edgesPending: hasEdges, parentWired: false, parentBeforeId });

    // Counted only once every write is in, so a failed issue is counted once.
    if (outcome === 'create') counts.created += 1;
    else counts.updated += 1;
    return {
      type: 'item',
      externalId: issue.externalId,
      plan: outcome,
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

/** What this run already did with an issue, or null when it has not written it. */
function outcomeInRun(
  mapped: Pick<ImportedIssue, 'runId' | 'runPlan'>,
  runId: string,
): 'create' | 'update' | null {
  if (mapped.runId !== runId) return null;
  return mapped.runPlan === 'create' || mapped.runPlan === 'update' ? mapped.runPlan : null;
}

/** What pass 2 works with for every edge of a run. */
interface EdgeEnv {
  source: ImportSource;
  ctx: ImportResolveContext;
  svcCtx: ServiceContext;
}

/** Pass 2 for ONE item: resolve its parent edge and its relationship links. Returns
 *  the warnings surfaced, the parent and link targets that have no work item
 *  (`missing`, by externalId), and the parent the import last gave the issue.
 *  `parentWired` is false only while the parent is one of `missing`. Never throws —
 *  a bad edge is a warning, not a 500. */
async function wireEdges(
  edge: PendingEdge,
  env: EdgeEnv,
  resolved: Map<string, ResolvedRef>,
): Promise<{
  warnings: string[];
  missing: string[];
  parentWired: boolean;
  parentBeforeId: string | null;
}> {
  const { source, ctx, svcCtx } = env;
  const warnings: string[] = [];
  const missing: string[] = [];
  let { parentBeforeId } = edge;

  if (edge.parentExternalId !== null) {
    const parent = await resolveRef(edge.parentExternalId, source, ctx, resolved);
    if (!parent) missing.push(edge.parentExternalId);
    const wired = await wireParent(edge, edge.parentExternalId, parent, env);
    warnings.push(...wired.warnings);
    parentBeforeId = wired.parentBeforeId;
  }
  const parentWired = missing.length === 0;

  // ── Relationship links ────────────────────────────────────────────────────
  for (const link of edge.links) {
    const target = await resolveRef(link.targetExternalId, source, ctx, resolved);
    if (!target) {
      missing.push(link.targetExternalId);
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

  return { warnings, missing, parentWired, parentBeforeId };
}

/** Put an item under the parent its source names (kind-parent matrix honoured),
 *  unless a person moved it in Motir since the import last gave it one. Answers the
 *  parent the import has now given it: unchanged when the item was not put there. */
async function wireParent(
  edge: PendingEdge,
  parentExternalId: string,
  parent: ResolvedRef | null,
  { ctx, svcCtx }: EdgeEnv,
): Promise<{ warnings: string[]; parentBeforeId: string | null }> {
  const { parentBeforeId } = edge;
  const unchanged = (...warnings: string[]) => ({ warnings, parentBeforeId });
  const item = await withWorkspaceServiceContext(ctx.workspaceId, (tx) =>
    workItemRepository.findById(edge.workItemId, tx),
  );
  // Under the parent the source names is where the import would put it, whoever did.
  const movedInMotir =
    item !== null && item.parentId !== parentBeforeId && item.parentId !== parent?.workItemId;

  if (movedInMotir) {
    const kept = `parent "${parentExternalId}" of "${edge.externalId}" not applied — its parent was changed in Motir`;
    // The source still owns the type, which is otherwise set along with the parent.
    const typeWarnings =
      parent && item.kind !== edge.desiredKind
        ? await applyEdgeUpdate(edge, { kind: edge.desiredKind }, 'type', svcCtx)
        : [];
    return unchanged(kept, ...typeWarnings);
  }
  if (!parent) {
    // A subtask with no resolvable parent stays the `task` it was created as.
    return unchanged(
      `parent "${parentExternalId}" of "${edge.externalId}" was not imported — left top-level`,
    );
  }
  if (!canParent(parent.desiredKind, edge.desiredKind)) {
    return unchanged(
      `"${parent.desiredKind}" cannot parent "${edge.desiredKind}" — parent edge of "${edge.externalId}" dropped`,
    );
  }
  const failed = await applyEdgeUpdate(
    edge,
    { parentId: parent.workItemId, kind: edge.desiredKind },
    'parent',
    svcCtx,
  );
  return failed.length > 0
    ? unchanged(...failed)
    : { warnings: [], parentBeforeId: parent.workItemId };
}

/** Write an item's parent or type in pass 2. A refusal is a warning, never fatal. */
async function applyEdgeUpdate(
  edge: PendingEdge,
  patch: { parentId?: string; kind: IssueType },
  what: 'parent' | 'type',
  svcCtx: ServiceContext,
): Promise<string[]> {
  try {
    await workItemsService.updateWorkItem(edge.workItemId, patch, svcCtx);
    return [];
  } catch (err) {
    return [
      `could not set ${what} of "${edge.externalId}": ${err instanceof Error ? err.message : String(err)}`,
    ];
  }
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
async function upsertMappingSafely(input: {
  workspaceId: string;
  projectId: string;
  source: ImportSource;
  externalId: string;
  workItemId: string;
  importId: string;
  sourceHash: string;
  runId: string;
  runPlan: 'create' | 'update';
  edgesPending: boolean;
  parentBeforeId: string | null;
  commentsMissing: boolean;
}): Promise<void> {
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

/** Close a run that was cut short. It is `failed` whatever it had already
 *  imported, never `partially_failed`: that status says the whole source was read,
 *  and the migrate wizard takes it as a finished import. A close that cannot be
 *  written is logged, so the error that ended the run is the one that leaves; the
 *  lease then frees the row. */
async function closeUnfinished(
  report: RunReport,
  importId: string,
  errorCode: string,
): Promise<void> {
  try {
    await report.close('failed', errorCode);
  } catch (err) {
    console.error('[importPersistService] could not close an unfinished import', { importId, err });
  }
}

type RunReport = ReturnType<typeof startReport>;

/**
 * What a run tells its import row, and asks it. The run screen reads the row, so
 * the counts and the log go there as the run works. Every write renews the row's
 * `updatedAt`, which is what keeps the run's claim (`importRunLease`), and is
 * fenced: a pass whose run was taken over writes nothing.
 *
 * A progress write that fails never ends the run. A close that fails throws.
 */
function startReport(importId: string, workspaceId: string, run: ImportRunPass) {
  const counts: ImportRunCounts = { created: 0, updated: 0, skipped: 0, failed: 0 };
  const log: ImportRunProgressRecord['log'] = [];
  const incomplete: ImportRunProgressRecord['incomplete'] = [];
  let lastWriteAt = Date.now();

  const write = (data: Prisma.ImportUncheckedUpdateManyInput): Promise<boolean> =>
    withWorkspaceServiceContext(workspaceId, (tx) =>
      importRepository.updateRun(importId, run, data, tx),
    );
  const countColumns = () => ({
    createdCount: counts.created,
    updatedCount: counts.updated,
    skippedCount: counts.skipped,
    failedCount: counts.failed,
  });
  const caughtUp = (): boolean =>
    counts.created + counts.updated + counts.skipped + counts.failed >= run.processedBefore;
  const progress = (final: Pick<ImportRunProgressRecord, 'incomplete' | 'errorCode'>) => ({
    runProgress: { log, ...final } satisfies ImportRunProgressRecord,
  });

  const writeProgress = async (): Promise<void> => {
    lastWriteAt = Date.now();
    try {
      await write(
        caughtUp()
          ? { ...countColumns(), ...progress({ incomplete: [], errorCode: null }) }
          : { updatedAt: new Date() },
      );
    } catch (err) {
      console.error('[importPersistService] could not renew a running import', { importId, err });
    }
  };

  /** Asked before each issue, so a stop takes effect at the next one. */
  const interruption = async (): Promise<Interruption | null> => {
    const row = await withWorkspaceServiceContext(workspaceId, (tx) =>
      importRepository.findRunControl(importId, tx),
    );
    if (row?.runId !== run.runId || row.runOwner !== run.owner) return 'superseded';
    return row.stopRequestedAt ? 'stopped' : null;
  };

  return {
    counts,
    /** Keep an issue's outcome for the screen's log and its incomplete list. */
    record: (item: ImportRunItem): void => {
      log.push({ externalId: item.externalId, plan: item.plan, failed: Boolean(item.error) });
      if (log.length > LOG_WINDOW) log.shift();
      if (item.notes?.length && !item.error) {
        incomplete.push({ externalId: item.externalId, message: item.notes.join('; ') });
      }
    },
    writeIfDue: async (): Promise<void> => {
      if (Date.now() - lastWriteAt >= IMPORT_RUN_PROGRESS_MS) await writeProgress();
    },
    /** Wait for the source's next page, which its retries can make long. The run
     *  stays claimed meanwhile, and a stop ends the wait: a page still on its way
     *  has written nothing. */
    awaitPage: async (work: Promise<SourceIssuePage>): Promise<SourceIssuePage | Interruption> => {
      // A page nobody waits for any more may still fail.
      work.catch(() => {});
      for (;;) {
        let timer: NodeJS.Timeout | undefined;
        const tick = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), IMPORT_RUN_PROGRESS_MS);
        });
        const page = await Promise.race([work, tick]).finally(() => clearTimeout(timer));
        if (page) return page;
        const interrupted = await interruption();
        if (interrupted) return interrupted;
        if (Date.now() - lastWriteAt >= IMPORT_RUN_HEARTBEAT_MS) await writeProgress();
      }
    },
    interruption,
    /** End the run, and let go of the connection config it was reading with. */
    close: async (status: Import['status'], errorCode: string | null): Promise<void> => {
      // A pass cut short before it caught up with an earlier one counted fewer issues
      // than the run brought in.
      const cutShort = status === 'stopped' || errorCode !== null;
      await write({
        status,
        ...(cutShort && !caughtUp() ? {} : countColumns()),
        ...progress({ incomplete, errorCode }),
        runConnection: Prisma.DbNull,
      });
    },
  };
}
