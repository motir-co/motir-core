import { randomUUID } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import { ReviewNothingToReviewError } from '@/lib/agentReview/errors';
import { reviewAgentNameOf } from '@/lib/agentReview/reviewAgentName';
import { reviewInFlightUnderLock } from '@/lib/agentReview/reviewOpenGuard';
import { isSkillReviewRunKeyOf, reviewSkillRunKey } from '@/lib/agentReview/reviewRunKey';
import { deliveriesVersion } from '@/lib/approvalGates/deliverySetVersion';
import type { ReviewRunStartDto, RunningReviewDto } from '@/lib/dto/agentReview';
import { approvalGateRepository } from '@/lib/repositories/approvalGateRepository';
import {
  dispatchRunRepository,
  type DispatchRunWithCards,
} from '@/lib/repositories/dispatchRunRepository';
import { userRepository } from '@/lib/repositories/userRepository';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { assertRunTokenScope, dispatchRunService } from '@/lib/services/dispatchRunService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { reviewSubjectDeliveries } from '@/lib/services/reviewVerdictService';
import { workItemsService } from '@/lib/services/workItemsService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { withWorkspaceContext } from '@/lib/workspaces/context';

// THE REVIEW RUN A PERSON'S AGENT OPENS WITH THE `motir review` SKILL (MOTIR-13771;
// `approval-gates.md` §12.19, `agent-reported-runs.md` AMENDMENT 1) — the service behind the
// MCP tool `start_review_run`.
//
// A review Motir starts itself (hosted, or in one of a person's My agents) is a `review` run
// on the card from its first second, and every surface that says *Reviewing* reads that run.
// A review run with the skill was invisible until its verdict. This opens the same run for
// it, so the surfaces need no second rule.
//
//   · WHO — anyone who may submit a verdict on the card: `work_item:edit`, the verdict
//     door's own key. Not the claim, the assignee or the routed set.
//   · WHAT — the verdict door's own subject (`reviewSubjectDeliveries`), so a card whose
//     verdict would be refused as not a run target, or as having nothing to review, is
//     refused here with the same error. The review need not have been asked yet.
//   · ONE AT A TIME — under the item's review lock, with both other doors. Another review
//     already running is an ANSWER, not an error: the agent tells its person where it runs.
//   · WRITES the run and nothing on the card: no status, no assignee, no implementer.
//
// It ends with its verdict (`dispatchRunService.completeAgentReviewWithin`), by its agent's
// own `close_work_item_run`, when its gate is superseded, or by the 60-minute lapse.

/** What {@link skillReviewRunService.start} takes, past the card. */
export interface StartSkillReviewInput {
  /** The agent harness, as it names itself — what the *Reviewing* row prints. */
  harness: string;
  model?: string | undefined;
  /** One value per review session: the same one again answers the run it opened. */
  requestKey: string;
}

async function describe(
  run: DispatchRunWithCards,
  ctx: ServiceContext,
  tx: Prisma.TransactionClient,
): Promise<RunningReviewDto> {
  const starter = run.createdById ? await userRepository.findById(run.createdById, tx) : null;
  return {
    runId: run.id,
    origin: run.origin,
    agentName: reviewAgentNameOf(run),
    startedByName: starter?.name ?? null,
    byCaller: run.createdById === ctx.userId,
    startedAt: run.startedAt.toISOString(),
  };
}

export const skillReviewRunService = {
  /**
   * Open the caller's review run of one card (see the header). Throws, before anything is
   * written: the card's not-found, `PermissionDeniedError`, `ReviewTargetNotRunTargetError`
   * and {@link ReviewNothingToReviewError}.
   */
  async start(
    projectId: string,
    identifier: string,
    input: StartSkillReviewInput,
    ctx: ServiceContext,
  ): Promise<ReviewRunStartDto> {
    assertRunTokenScope(null, ctx);
    const item = await workItemsService.getWorkItemByIdentifier(projectId, identifier, ctx);
    await projectAccessService.assertPermission(projectId, ctx, 'work_item:edit');
    const opener = { userId: ctx.userId, requestKey: input.requestKey };
    const scope = { userId: ctx.userId, workspaceId: ctx.workspaceId };

    return withWorkspaceContext(scope, async (tx): Promise<ReviewRunStartDto> => {
      const subjectVersion = deliveriesVersion(
        await reviewSubjectDeliveries(
          item,
          await workItemDeliveryRepository.listByWorkItemWithChecks(item.id, tx),
          ctx.workspaceId,
          tx,
        ),
      );
      if (subjectVersion === null) throw new ReviewNothingToReviewError(item.identifier);
      const review = await approvalGateRepository.findLatestByWorkItem(item.id, 'agent_review', tx);
      const gateId =
        review?.state === 'awaiting' && review.subjectVersion === subjectVersion ? review.id : null;

      const idempotencyKey = reviewSkillRunKey(
        item.id,
        { gateId, subjectVersion },
        opener,
        randomUUID(),
      );
      const running = await reviewInFlightUnderLock(tx, {
        workspaceId: ctx.workspaceId,
        workItemId: item.id,
        idempotencyKey,
      });
      if (running) {
        const run = await dispatchRunRepository.findByIdWithCards(running.id, tx);
        /* v8 ignore next -- read a statement ago in this transaction */
        if (!run) throw new Error(`review run ${running.id} vanished inside its own read`);
        if (isSkillReviewRunKeyOf(run.idempotencyKey, opener)) {
          return { outcome: 'mine', key: item.identifier, runId: run.id, subjectVersion, gateId };
        }
        return {
          outcome: 'already_running',
          key: item.identifier,
          running: await describe(run, ctx, tx),
        };
      }

      const runId = await dispatchRunService.openAgentReviewWithin(
        {
          projectId,
          workItemId: item.id,
          key: item.identifier,
          harness: input.harness.trim(),
          model: input.model?.trim() || undefined,
          idempotencyKey,
          gateId,
          subjectVersion,
        },
        ctx,
        tx,
      );
      // A fresh attempt after *Review could not run* reads *Reviewing*, as a press's does.
      if (gateId !== null)
        await approvalGateRepository.setReviewUnavailableReason(gateId, null, tx);
      return { outcome: 'started', key: item.identifier, runId, subjectVersion, gateId };
    });
  },
};
