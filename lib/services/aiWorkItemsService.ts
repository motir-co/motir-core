import {
  motirSystemContext,
  resolveServiceProjectByKey,
  SystemPrincipalNotProvisionedError,
} from '@/lib/ai/serviceAuth';
import type { Plan } from '@/generated/prisma/client';
import { bugDestinationService } from '@/lib/services/bugDestinationService';
import { workItemsService } from '@/lib/services/workItemsService';
import { isPlannerBugHomeMarker } from '@/lib/ai/plannerBugHome';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import type { WorkItemDto } from '@/lib/dto/workItems';
import type { Locale } from '@/lib/i18n/locales';
import type { JobRequestAuth } from '@/lib/ai/jobAuth';
import {
  NATIVE_PLANNER_HARNESS,
  PLANNER_BUG_FILED_CHANGE_KIND,
  PLANNER_BUGS_PER_JOB,
} from '@/lib/ai/plannerTenantBug';
import { NoPlanForJobError, PlannerBugCapExceededError } from '@/lib/plans/errors';
import { FiledBugClosedError } from '@/lib/ai/filedBugErrors';
import { commentsService } from '@/lib/services/commentsService';
import { workflowsService } from '@/lib/services/workflowsService';
import { WorkItemNotFoundError } from '@/lib/workItems/errors';
import type { CommentDTO } from '@/lib/dto/comments';
import { planRepository } from '@/lib/repositories/planRepository';
import { planRevisionRepository } from '@/lib/repositories/planRevisionRepository';
import { planRevisionsService } from '@/lib/services/planRevisionsService';
import type { PlanRevisionAgentActor } from '@/lib/services/planRevisionsService';
import { withWorkspaceContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { attachmentsService } from '@/lib/services/attachmentsService';
import type { AttachmentDTO } from '@/lib/dto/attachments';

// The AI bug-filing write path (MOTIR-1450) — the ONE service method the
// internal `POST /api/internal/ai/work-items` route calls. The AI self-learning
// loop (965 inward / 967 outward, via the 1438 `log_planning_bug` engine tool)
// files a `kind: bug` into a NAMED project as the Motir SYSTEM principal.
//
// Thin by design: it RESOLVES the project + optional parent KEYS to ids and
// delegates to `workItemsService.createWorkItem`, so every guard — the
// kind-parent matrix, the 6.4 project-edit gate, the 404-not-403 tenant gate,
// the key allocation, the initial-status seed — runs in the create service
// UNCHANGED (no bypassed validation). This is the immediate-create analogue of
// the MCP `create_work_item` tool, but driven by the service-bearer principal
// (MOTIR-1451's `resolveServiceProjectByKey` + `ServiceContext`) rather than a
// cookie session or a PAT.

export interface FileServiceBugInput {
  /** The `PROD`-style key of the TARGET project (resolved within the system
   *  principal's workspace — 404-not-403 if it isn't there). */
  projectKey: string;
  title: string;
  descriptionMd?: string | null;
  /** Optional parent work-item key (e.g. `MOTIR-819`) in the SAME project, OR the
   *  drift-proof `PLANNER_BUG_HOME_MARKER` sentinel (`@planner-bug-home`), which
   *  FILES the bug into the project's PLANNER-BUG destination folder rather than
   *  parenting it (Story MOTIR-5818 · MOTIR-5822; the ladder is
   *  `bugDestinationService.resolvePlannerBug`). When omitted, the bug is filed
   *  into the project's BUG DESTINATION — its folder, or the project root (a
   *  top-level `bug` is matrix-legal). */
  parentKey?: string | null;
  /** The language the title and description are written in (Story MOTIR-7731 ·
   *  MOTIR-8097). Omitted, the organisation's content language is recorded. */
  language?: Locale;
}

/**
 * Whose name a planner-filed bug goes on (MOTIR-13797). A plan a person started
 * files as that person, the job token's user. A `cadence` plan was started by
 * nobody: its token carries a stand-in manager only as the job's read scope, so
 * the bug is Motir's. A deployment with no Motir system account (a self-hosted
 * build) keeps the token's user, because a work item needs a reporter.
 */
async function plannerBugAuthor(
  origin: Plan['origin'],
  tokenCtx: ServiceContext,
): Promise<ServiceContext> {
  if (origin !== 'cadence') return tokenCtx;
  try {
    return await motirSystemContext(tokenCtx.workspaceId);
  } catch (err) {
    if (!(err instanceof SystemPrincipalNotProvisionedError)) throw err;
    return tokenCtx;
  }
}

export const aiWorkItemsService = {
  async fileBug(input: FileServiceBugInput, ctx: ServiceContext): Promise<WorkItemDto> {
    const project = await resolveServiceProjectByKey(input.projectKey, ctx);

    let parentId: string | null = null;
    let plannerBug = false;
    const rawParentKey = input.parentKey?.trim() ?? '';
    if (rawParentKey !== '') {
      if (isPlannerBugHomeMarker(rawParentKey)) {
        // MOTIR-1466 — the DRIFT-PROOF path: the config carries the marker, not a
        // numeric key, so it never dangles across deploys. MOTIR-5822 — the marker
        // no longer names a PARENT at all. It used to resolve to a story found by
        // its title, and that story became a container every read treats as open
        // work (MOTIR-5296's shape, for the product bugs). It now FILES the bug
        // into the planner-bug destination, below, with `parentId` left null.
        plannerBug = true;
      } else {
        // A literal `MOTIR-<n>` identifier. The parent must live in the SAME
        // project. `getWorkItemByIdentifier` applies the tenant gate + browse check
        // and throws `WorkItemNotFoundError` (no existence leak) for an unknown /
        // cross-tenant key; the create service re-checks same-project + kind-legality.
        const parent = await workItemsService.getWorkItemByIdentifier(
          project.id,
          rawParentKey.toUpperCase(),
          ctx,
        );
        parentId = parent.id;
      }
    }

    // No parent ⇒ a FOLDER placement. The marker reads the PLANNER-bug ladder
    // (its destination → the product destination → the root, MOTIR-5822); no
    // parentKey at all reads the product BUG DESTINATION (Story MOTIR-4927 ·
    // MOTIR-4937). Every rung is legal, so neither path can fail for want of a
    // place. A named parent key is kept exactly as before, and never also filed
    // (`parentId` and `folderId` are exclusive).
    const folderId =
      parentId === null
        ? (
            await withWorkspaceServiceContext(ctx.workspaceId, (tx) =>
              plannerBug
                ? bugDestinationService.resolvePlannerBug(project.id, tx)
                : bugDestinationService.resolve(project.id, tx),
            )
          ).folderId
        : null;

    return workItemsService.createWorkItem(
      {
        projectId: project.id,
        kind: 'bug',
        title: input.title,
        parentId,
        folderId,
        descriptionMd: input.descriptionMd ?? null,
        ...(input.language !== undefined ? { language: input.language } : {}),
      },
      ctx,
    );
  },

  /**
   * Attach ONE file to a work item, AS the system principal (MOTIR-7723) — the
   * service-bearer twin of `POST /api/v1/work-items/{key}/attachments`, for the
   * caller that holds no PAT: motir-ai, putting `planning-record.json` on the
   * planning bug it has just filed through {@link fileBug}.
   *
   * Resolves the KEY the way `fileBug` resolves its parent — the project inside
   * the principal's workspace (404-not-403), then the item by identifier — and
   * hands the id to `attachmentsService.attachToWorkItem`, the ONE upload
   * implementation (`attachment-api-door.md` §1). Every gate runs there
   * unchanged: `attachment:create`, size, MIME, the per-user throttle and the
   * org storage cap. The row is stamped `api`, the source every non-panel
   * upload entrance writes.
   */
  async attachFile(
    input: { identifier: string; file: File },
    ctx: ServiceContext,
  ): Promise<AttachmentDTO> {
    const identifier = input.identifier.trim().toUpperCase();
    const dash = identifier.lastIndexOf('-');
    const project = await resolveServiceProjectByKey(identifier.slice(0, dash), ctx);
    const item = await workItemsService.getWorkItemByIdentifier(project.id, identifier, ctx);
    return attachmentsService.attachToWorkItem(item.id, input.file, ctx, 'api');
  },

  /**
   * Replace the description of a bug the SYSTEM PRINCIPAL ITSELF FILED
   * (MOTIR-7723). The planning alarm files its bug with the machine record
   * inline, attaches the record through {@link attachFile}, and then settles the
   * body to say which of the two the reader should open — a fact it only has
   * after the bug exists.
   *
   * ⚠️ THE BOUND IS THE REPORTER. The service bearer may target any project in
   * the meta workspace, so without this check it could rewrite a card a person
   * wrote. Anything that is not a `bug` reported by this principal reads as
   * `WorkItemNotFoundError` (404) — the same answer an unknown key gets, so the
   * route says nothing about cards it may not touch. Every edit guard
   * (`updateWorkItem`'s edit gate, the row lock, the revision) runs unchanged.
   */
  async updateFiledBugDescription(
    input: { identifier: string; descriptionMd: string; language?: Locale },
    ctx: ServiceContext,
  ): Promise<WorkItemDto> {
    const identifier = input.identifier.trim().toUpperCase();
    const dash = identifier.lastIndexOf('-');
    const project = await resolveServiceProjectByKey(identifier.slice(0, dash), ctx);
    const item = await workItemsService.getWorkItemByIdentifier(project.id, identifier, ctx);
    if (item.kind !== 'bug' || item.reporterId !== ctx.userId) {
      throw new WorkItemNotFoundError(identifier);
    }
    return workItemsService.updateWorkItem(
      item.id,
      {
        descriptionMd: input.descriptionMd,
        ...(input.language !== undefined ? { language: input.language } : {}),
      },
      ctx,
    );
  },

  /**
   * File ONE `bug` into the JOB'S OWN project, as the job token's user — or as
   * Motir when nobody started the plan ({@link plannerBugAuthor}) — (Story
   * MOTIR-4053 · Subtask MOTIR-4076): the planner's `log_bug` sink, and the
   * FIRST non-proposal a planning run writes into a customer's tenant.
   * `motir-ai/docs/decisions/planner-files-tenant-bug.md` decides that it may,
   * and §3 fixes the bound this method enforces:
   *
   *   KIND     — `bug`, hard-wired; there is no kind argument to get wrong.
   *   PROJECT  — the token's `projectId` claim, never a body field. The job's
   *              plan must sit in THAT project, or the job resolves to no plan
   *              (404, the no-leak posture) — the same answer the append seam
   *              gives a job that is not this tenant's.
   *   VOLUME   — `PLANNER_BUGS_PER_JOB`, counted on the plan trail UNDER THE
   *              PLAN'S ROW LOCK, so two filings on one job cannot both pass.
   *   RECORD   — the item's native planning triple, and a `bug_filed` row on
   *              the plan's trail naming the key (the plan timeline renders it).
   *
   * ⚠️ THE CREATE RUNS INSIDE THE LOCKED TRANSACTION, THROUGH ITS OWN. The
   * outer transaction holds the plan row (`lockById`) so the count is
   * serialized; `workItemsService.createWorkItem` is not tx-injectable — it
   * owns its key allocation + insert in ONE transaction of its own, and every
   * create guard (kind-parent matrix, the edit gate, the 404-not-403 tenant
   * gate, RLS on the insert) runs there UNCHANGED. The two transactions touch
   * disjoint rows (the outer only ever locks `plan`), so there is no deadlock
   * and no lost update: a second filing blocks on the lock until this one has
   * committed its trail row, then counts it. The cost is a plan-row lock held
   * for one create (tens of milliseconds), which is what the bound is for.
   *
   * Placement (`parentKey`) is the tool's decision (MOTIR-4077); here it is
   * only resolved INSIDE the token's project — a key from anywhere else is
   * `WorkItemNotFoundError` (404), typed apart from a bad token's 401 so the
   * caller can tell "wrong project" from "not authenticated".
   *
   * PLANLESS JOBS (Story MOTIR-7797 · MOTIR-7799; decision MOTIR-7798 Q2). A job
   * with no plan in the token's project is refused (`NoPlanForJobError`, 404) ON
   * PURPOSE, and there is no planless arm. The job token carries NO job id
   * (`lib/ai/jobToken.ts` — its claims are user, workspace, project, iat, exp):
   * `jobId` is a body field the caller writes, so a counter keyed on a job with
   * no row here is a counter whose key the caller chooses, and a fresh `jobId`
   * per call would reset it — that is not a bound. None is needed, because every
   * run that opens PART 1 (the conversation) has its plan before the model can
   * call `log_bug`: (1) `aiPlanEditsService.submitPlanEditJob` — behind the
   * conversation's `planChangeSessionsService.submit`, MCP `submit_plan_session`
   * and every expand / augment / contextual submit — opens the Plan with
   * `sourceJobId: jobId` straight after motir-ai accepts the job, and
   * `aiGenerationService.startGeneration` does the same; (2) motir-ai's
   * `openPart1` already hands the conversation `planInFlight(jobToken, job.id)`,
   * which `clear_plan` withdraws through and which would not work without that
   * plan. `tests/integration/ai/logBugConversationJob.test.ts` pins (1). The only
   * `plan` submit with no plan is the onboarding ROUTING run, which plans nothing
   * and never opens PART 1. So the conversation and the phases of one job share
   * the same `PLANNER_BUGS_PER_JOB`.
   *
   * `explanationMd` (optional, MOTIR-7799) is written at birth by the same create
   * as an `ai_draft` explanation; absent means none.
   */
  async filePlannerBug(
    input: FilePlannerBugInput,
    auth: JobRequestAuth,
  ): Promise<FiledPlannerBugDto> {
    const { ctx, projectId } = auth;

    // The job's plan, resolved like every seam beside it — by `sourceJobId`,
    // workspace-scoped through the bound read (a foreign tenant's plan is
    // INVISIBLE, not forbidden) — and then pinned to the TOKEN's project: a
    // token minted for project A may not file on a job whose plan is B's.
    const plan = await withWorkspaceServiceContext(ctx.workspaceId, (tx) =>
      planRepository.findBySourceJobId(input.jobId, ctx.workspaceId, tx),
    );
    if (!plan || plan.projectId !== projectId) throw new NoPlanForJobError(input.jobId);

    let parentId: string | null = null;
    const rawParentKey = input.parentKey?.trim() ?? '';
    if (rawParentKey !== '') {
      // Scoped to the token's project: the browse gate + tenant gate throw
      // `WorkItemNotFoundError` for a key in another project or tenant, and the
      // create service re-checks same-project + kind-legality.
      const parent = await workItemsService.getWorkItemByIdentifier(
        projectId,
        rawParentKey.toUpperCase(),
        ctx,
      );
      parentId = parent.id;
    }

    // The native planning triple (`work-item-provenance.md` Decision 5) — the
    // SAME values `materialize` stamps on a proposal, so a card the planner
    // filed and a card it proposed read the same author. The model is the
    // run's own (self-reported free text, trimmed, empty → null).
    const model = input.model?.trim() ?? '';
    const actor: PlanRevisionAgentActor = {
      source: 'native',
      harness: NATIVE_PLANNER_HARNESS,
      model: model === '' ? null : model,
    };

    const authorCtx = await plannerBugAuthor(plan.origin, ctx);

    return withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId, projectId },
      async (tx) => {
        const locked = await planRepository.lockById(plan.id, tx);
        if (!locked) throw new NoPlanForJobError(input.jobId);
        const filed = await planRevisionRepository.countByPlanAndKind(
          plan.id,
          PLANNER_BUG_FILED_CHANGE_KIND,
          tx,
        );
        if (filed >= PLANNER_BUGS_PER_JOB) {
          throw new PlannerBugCapExceededError(plan.id, PLANNER_BUGS_PER_JOB, filed);
        }

        // A planner bug that names no parent is one Motir files on its own, so it
        // goes where the project files those (MOTIR-4937) — read in this
        // transaction, under the same binding as the cap it is counted against.
        const folderId =
          parentId === null ? (await bugDestinationService.resolve(projectId, tx)).folderId : null;

        const dto = await workItemsService.createWorkItem(
          {
            projectId,
            kind: 'bug',
            title: input.title,
            parentId,
            folderId,
            descriptionMd: input.descriptionMd ?? null,
            ...(input.explanationMd != null && input.explanationMd.trim() !== ''
              ? { explanationMd: input.explanationMd, explanationSource: 'ai_draft' as const }
              : {}),
            storyPoints: input.storyPoints ?? null,
            estimateMinutes: input.estimateMinutes ?? null,
            provenance: {
              planning: { source: 'native', harness: actor.harness, model: actor.model },
            },
          },
          authorCtx,
        );

        // The RECORD, in the SAME transaction as the count it will be counted
        // by. `changedById` follows `createPlan`'s own rule: null on a `cadence`
        // plan, whose credential is the owner's and whose act is nobody's.
        await planRevisionsService.recordRevision(
          {
            planId: plan.id,
            changedById: plan.origin === 'cadence' ? null : ctx.userId,
            changeKind: PLANNER_BUG_FILED_CHANGE_KIND,
            actor,
            diff: { workItemId: dto.id, workItemKey: dto.identifier, title: dto.title },
          },
          tx,
        );

        return { key: dto.identifier, id: dto.id };
      },
    );
  },
  /**
   * Comment on a bug Motir filed itself (MOTIR-7722) — how a REPEAT planning
   * failure lands: the same error code, session kind and model inside motir-ai's
   * 24-hour window adds its record to the open bug rather than filing another.
   *
   * The door is deliberately narrow. The item must be a `bug` the SYSTEM
   * principal reported, so the service bearer cannot comment on a person's
   * card; anything else answers 404, the same as a key that does not exist. A
   * bug that is archived or in its project's done category answers
   * `FiledBugClosedError` (409), and motir-ai files a new bug instead. The
   * comment itself goes through `commentsService.addComment`, unbypassed.
   */
  async commentOnFiledBug(
    input: { identifier: string; bodyMd: string },
    ctx: ServiceContext,
  ): Promise<CommentDTO> {
    const identifier = input.identifier.trim().toUpperCase();
    const projectKey = identifier.slice(0, identifier.lastIndexOf('-'));
    const project = await resolveServiceProjectByKey(projectKey, ctx);
    const item = await workItemsService.getWorkItemByIdentifier(project.id, identifier, ctx);
    if (item.kind !== 'bug' || item.reporterId !== ctx.userId) {
      throw new WorkItemNotFoundError(identifier);
    }
    if (item.archivedAt !== null) throw new FiledBugClosedError(identifier);
    const terminal = await workflowsService.getTerminalStatusKeys(project.id, ctx.workspaceId);
    if (terminal.has(item.status)) throw new FiledBugClosedError(identifier);
    return commentsService.addComment(item.id, { bodyMd: input.bodyMd }, ctx);
  },
};

/** The planner's `log_bug` input — what `POST /api/internal/ai/log-bug` carries. */
export interface FilePlannerBugInput {
  /** The planning job — resolves the plan the filing is recorded on and counted against. */
  jobId: string;
  title: string;
  descriptionMd?: string | null;
  /** The bug's explanation (MOTIR-7799), written at birth as an `ai_draft`; absent/blank → none. */
  explanationMd?: string | null;
  /** The size of the FIX (MOTIR-5655); absent → the bug is filed without one. */
  storyPoints?: number | null;
  estimateMinutes?: number | null;
  /** Optional parent key (`MOTIR-<n>`), resolved INSIDE the token's project; omitted → the project's
   *  BUG DESTINATION, its folder or the project root (MOTIR-4937). */
  parentKey?: string | null;
  /** The run's planner model, for the item's provenance triple and the trail row. */
  model?: string | null;
}

/** What the filing returns — the KEY, because motir-ai's next act is to name it in `blockedByRefs`. */
export interface FiledPlannerBugDto {
  key: string;
  id: string;
}
