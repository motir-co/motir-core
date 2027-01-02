'use server';

import { redirect } from 'next/navigation';
import { getErrorsTranslator, getServerTranslator } from '@/lib/i18n/errorsTranslator';
import { foldersService } from '@/lib/services/foldersService';
import { CrossProjectFolderError, FolderNotFoundError } from '@/lib/folders/errors';
import { ProjectAccessDeniedError } from '@/lib/projects/errors';
import { getSession } from '@/lib/auth';
import { getActiveProject } from '@/lib/projects';
import { workItemsService } from '@/lib/services/workItemsService';
import { explanationLanguageFromClient } from '@/lib/ai/explanationSource';
import type { Locale } from '@/lib/i18n/locales';
import { workItemErrorMessage } from '@/lib/workItems/errorMessages';
import { approvalGatesService } from '@/lib/services/approvalGatesService';
import type { ApprovalGatePendingPayloadDTO } from '@/lib/dto/approvalGate';
import type { PlanHoldDTO } from '@/lib/dto/plans';
import {
  ApprovalGatePendingError,
  MarkedCardCannotReopenError,
  ObsolescenceRequiresFinishedError,
  PlanTargetHeldError,
  IllegalParentTypeError,
  IllegalTransitionError,
  StaleWorkItemError,
  UnknownStatusError,
  WorkItemError,
} from '@/lib/workItems/errors';
import type {
  ExecutorDto,
  WorkItemDifficultyDto,
  WorkItemObsolescenceDto,
  WorkItemKindDto,
  WorkItemPriorityDto,
  WorkItemTypeDto,
  WorkItemExplanationSourceDto,
  WorkItemPlacementDto,
} from '@/lib/dto/workItems';
import { unmappedActionRefusalMessage } from '@/lib/actions/unmappedRefusal';

// Server Actions for the issue edit form (Subtask 2.3.6). Two DISTINCT paths —
// the whole point of closing finding #46: non-status fields go through
// `updateWorkItem` (status is no longer a patch field), status goes through the
// gated `updateStatus` (2.2.4). Both resolve the active project server-side and
// trust `updateWorkItem`/`updateStatus`'s workspace gating; the edit form
// submits the `updatedAt` it read for optimistic-concurrency.
//
// Neither action revalidates a path. The returned `updatedAt` IS the
// confirmation — callers mark their optimistic value confirmed and move on
// (bug-inline-status-revert-on-second-edit). A `revalidatePath('/items')`
// here made every field update's action response carry a whole-page RSC
// repaint, so two quick inline edits raced multiple full-tree snapshots and a
// stale one could apply last, reverting an unrelated row's display. Surfaces
// that need a re-read after a STALE conflict call `router.refresh()`
// themselves; navigations re-render fresh anyway (dynamic route).

export interface UpdateIssueInput {
  id: string;
  // Optimistic-concurrency token the edit form reads and submits. OPTIONAL so a
  // caller without a freshly-read `updatedAt` can reuse this same field-update
  // path — the board's cross-lane drag-reassign (Subtask 3.3.5) does this: a
  // `BoardCardDto` carries no `updatedAt`, and a board drop is last-write-wins
  // (mirror-faithful — Jira board drags don't concurrency-check). When omitted,
  // `updateWorkItem` skips the stale check (it already treats it as optional).
  expectedUpdatedAt?: string;
  kind?: WorkItemKindDto;
  title?: string;
  descriptionMd?: string | null;
  // The "why this matters" axis. Editing it here routes through updateWorkItem's
  // explanationSource state machine (editing an ai_draft auto-flips it to
  // user_edited; a user_authored one stays user_authored).
  explanationMd?: string | null;
  // Explanation provenance (Subtask 8.8.12). The edit form sends `ai_draft` for
  // an untouched fresh AI draft and `user_edited` once the user edits a draft;
  // it omits the field when the explanation was hand-typed or untouched, so the
  // service's auto-flip rule applies. Explicit values win over the auto-flip.
  explanationSource?: WorkItemExplanationSourceDto;
  // The language a drafted explanation was written in (MOTIR-8744) — only
  // `explanation` is honoured, as on create.
  languages?: { explanation?: Locale };
  parentId?: string | null;
  assigneeId?: string | null;
  priority?: WorkItemPriorityDto;
  dueDate?: string | null;
  estimateMinutes?: number | null;
  // Work-item TYPE + EXECUTOR (Story 2.7). The detail-rail inline picker
  // (2.7.4) sends `type` (seeding `executor` when none is set yet) or
  // `executor` alone (an override). `updateWorkItem` owns the leaf-only +
  // seed-if-absent rules (2.7.3); a `type`/`executor` on a non-leaf kind is
  // rejected there with a typed error the catch below surfaces.
  type?: WorkItemTypeDto | null;
  executor?: ExecutorDto | null;
  // DIFFICULTY (Story MOTIR-6016) — set / change / clear from the rail. Leaf-only
  // is the service's rule (DIFFICULTY_NOT_ALLOWED_ON_KIND), surfaced below.
  difficulty?: WorkItemDifficultyDto | null;
  // OBSOLESCENCE (Story MOTIR-6575 · MOTIR-6674) — the mark and its note, from the
  // rail and the peek. A MARK needs a finished card (MOTIR-6672); the service's
  // OBSOLESCENCE_REQUIRES_FINISHED comes back typed below, for the field to show.
  obsolescence?: WorkItemObsolescenceDto | null;
  obsolescenceNoteMd?: string | null;
}

export type IssueActionResult =
  | { ok: true; updatedAt: string }
  | {
      ok: false;
      error: string;
      field?: 'parent' | 'status';
      stale?: boolean;
      /** Set ONLY for a HELD move: an approval-gate refusal (MOTIR-5526), which the
       *  status control renders in place with a door into the approval from
       *  `gate`; or a plan hold (MOTIR-6265), rendered with a Review plan door
       *  from `plan`; or a marked card's reopen (MOTIR-6676), rendered with a Clear
       *  the mark door from `mark`. */
      code?:
        | 'APPROVAL_GATE_PENDING'
        | 'PLAN_TARGET_HELD'
        | 'MARKED_CARD_CANNOT_REOPEN'
        | 'OBSOLESCENCE_REQUIRES_FINISHED';
      gate?: ApprovalGatePendingPayloadDTO;
      plan?: PlanHoldDTO;
      mark?: WorkItemObsolescenceDto;
    };

async function requireContext() {
  const session = await getSession();
  if (!session) redirect('/sign-in');
  const ctx = await getActiveProject();
  if (!ctx) redirect('/dashboard');
  return ctx;
}

export async function updateIssueAction(input: UpdateIssueInput): Promise<IssueActionResult> {
  const ctx = await requireContext();
  try {
    // Workspace gate: getWorkItem 404s a cross-workspace id before any write
    // (updateWorkItem itself doesn't re-check the tenant).
    await workItemsService.getWorkItem(input.id, ctx);
    const updated = await workItemsService.updateWorkItem(
      input.id,
      {
        kind: input.kind,
        title: input.title,
        descriptionMd: input.descriptionMd,
        explanationMd: input.explanationMd,
        explanationSource: input.explanationSource,
        ...explanationLanguageFromClient(input.languages, input.explanationMd),
        parentId: input.parentId,
        assigneeId: input.assigneeId,
        priority: input.priority,
        dueDate: input.dueDate,
        estimateMinutes: input.estimateMinutes,
        type: input.type,
        executor: input.executor,
        difficulty: input.difficulty,
        obsolescence: input.obsolescence,
        obsolescenceNoteMd: input.obsolescenceNoteMd,
      },
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      { expectedUpdatedAt: input.expectedUpdatedAt },
    );
    return { ok: true, updatedAt: updated.updatedAt };
  } catch (err) {
    const t = await getErrorsTranslator();
    if (err instanceof StaleWorkItemError)
      return { ok: false, error: workItemErrorMessage(err, t), stale: true };
    if (err instanceof IllegalParentTypeError)
      return { ok: false, error: workItemErrorMessage(err, t), field: 'parent' };
    // A mark on a card that is no longer finished (reopened in another tab): the
    // field reverts and says so in place, from the code (MOTIR-6674).
    if (err instanceof ObsolescenceRequiresFinishedError) {
      const tw = await getServerTranslator('workItems');
      return {
        ok: false,
        // The design's in-place sentence (MOTIR-6670's string table): the field
        // the reader pressed is where the card turned out to be unfinished.
        error: tw('obsolescence.refused.requiresFinished'),
        code: 'OBSOLESCENCE_REQUIRES_FINISHED',
      };
    }
    if (err instanceof WorkItemError) return { ok: false, error: workItemErrorMessage(err, t) };
    const refused = await unmappedActionRefusalMessage(err, 'updateIssueAction');
    if (refused) return { ok: false, error: refused };
    throw err;
  }
}

/**
 * File a work item into a folder, or take it out of one, from the quick view's
 * Folder field (Story MOTIR-5308 · MOTIR-5316). Transport only: the placement
 * rules — filing clears a work-item parent, a subtask may not land at the root —
 * are `fileWorkItem`'s. Answers in the rail's own result shape, and the success
 * arm carries the row's new `updatedAt` so the rail's NEXT edit submits a fresh
 * token (MOTIR-5352).
 */
export async function fileWorkItemAction(input: {
  workItemId: string;
  folderId: string | null;
}): Promise<IssueActionResult> {
  const ctx = await requireContext();
  try {
    const result = await foldersService.fileWorkItem(
      input.workItemId,
      { folderId: input.folderId ?? null },
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
    );
    return { ok: true, updatedAt: result.updatedAt };
  } catch (err) {
    if (err instanceof FolderNotFoundError || err instanceof CrossProjectFolderError) {
      const tf = await getServerTranslator('folders');
      return { ok: false, error: tf('fileRefused') };
    }
    if (err instanceof ProjectAccessDeniedError) {
      const ta = await getServerTranslator('projectAccess');
      return { ok: false, error: ta('readOnlyHint') };
    }
    if (err instanceof WorkItemError) {
      const t = await getErrorsTranslator();
      return { ok: false, error: workItemErrorMessage(err, t) };
    }
    const refused = await unmappedActionRefusalMessage(err, 'fileWorkItemAction');
    if (refused) return { ok: false, error: refused };
    throw err;
  }
}

export type WorkItemPlacementActionResult =
  | { ok: true; placement: WorkItemPlacementDto }
  | { ok: false; error: string };

/**
 * Where a work item sits NOW (Story MOTIR-5309 · MOTIR-5381) — the item page's
 * placement channel asks this after the rail's Parent or Folder field moved the
 * item. Transport only over `workItemsService.getWorkItemPlacement`: the same
 * mapper the page's first render reads, the same browse gate, and the same
 * not-found for an item in another project or workspace. A refusal is a result,
 * never a throw — the channel keeps its last value.
 */
export async function getWorkItemPlacementAction(
  workItemId: string,
): Promise<WorkItemPlacementActionResult> {
  const ctx = await requireContext();
  try {
    const placement = await workItemsService.getWorkItemPlacement(ctx.projectId, workItemId, {
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
    });
    return { ok: true, placement };
  } catch (err) {
    if (err instanceof ProjectAccessDeniedError) {
      const ta = await getServerTranslator('projectAccess');
      return { ok: false, error: ta('readOnlyHint') };
    }
    if (err instanceof WorkItemError) {
      const t = await getErrorsTranslator();
      return { ok: false, error: workItemErrorMessage(err, t) };
    }
    const refused = await unmappedActionRefusalMessage(err, 'getWorkItemPlacementAction');
    if (refused) return { ok: false, error: refused };
    throw err;
  }
}

export async function changeStatusAction(input: {
  id: string;
  toStatusKey: string;
}): Promise<IssueActionResult> {
  const ctx = await requireContext();
  try {
    const updated = await workItemsService.updateStatus(
      input.id,
      input.toStatusKey,
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      { mover: 'person' },
    );
    return { ok: true, updatedAt: updated.updatedAt };
  } catch (err) {
    const t = await getErrorsTranslator();
    // A pending approval owns the target status (MOTIR-5526) — carried with its
    // code and the render payload, so every surface committing through this
    // action can say so on the status control. Every other failure keeps
    // `{ ok: false, error }`.
    if (err instanceof ApprovalGatePendingError) {
      return {
        ok: false,
        error: workItemErrorMessage(err, t),
        field: 'status',
        code: 'APPROVAL_GATE_PENDING',
        gate: await approvalGatesService.describePendingRefusal(err, {
          userId: ctx.userId,
          workspaceId: ctx.workspaceId,
        }),
      };
    }
    // An undecided plan holds the card at Planning (MOTIR-6265) — its code and its
    // complete payload, so the status control can say which plan and open it.
    if (err instanceof PlanTargetHeldError) {
      return {
        ok: false,
        error: workItemErrorMessage(err, t),
        field: 'status',
        code: 'PLAN_TARGET_HELD',
        plan: err.payload,
      };
    }
    // A marked card cannot be reopened (MOTIR-6672 · MOTIR-6676) — its code and the
    // mark, so the status control says so in place with its Clear the mark door.
    if (err instanceof MarkedCardCannotReopenError) {
      return {
        ok: false,
        error: workItemErrorMessage(err, t),
        field: 'status',
        code: 'MARKED_CARD_CANNOT_REOPEN',
        mark: err.obsolescence,
      };
    }
    if (err instanceof IllegalTransitionError || err instanceof UnknownStatusError)
      return { ok: false, error: workItemErrorMessage(err, t), field: 'status' };
    if (err instanceof WorkItemError) return { ok: false, error: workItemErrorMessage(err, t) };
    const refused = await unmappedActionRefusalMessage(err, 'changeStatusAction');
    if (refused) return { ok: false, error: refused };
    throw err;
  }
}
