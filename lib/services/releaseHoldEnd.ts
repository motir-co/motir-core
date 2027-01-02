import type { Prisma } from '@/generated/prisma/client';
import { dispatchRunRepository } from '@/lib/repositories/dispatchRunRepository';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { ReleaseHeldError } from '@/lib/workItems/errors';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { deferUntilCommit } from '@/lib/workspaces/afterCommit';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { promoteDeliveredCardsOnGreen } from './ciPromotion';

// HOW A HOLD FOR A RELEASE ENDS (Story MOTIR-7139 · MOTIR-13914): who may end it, and what
// is asked again once it has. Beside `releaseHold.ts`, which the promotion itself reads.

/**
 * A hosted run that was already under way when the hold began does not end it (MOTIR-13914).
 * Only a run's own credential says which run is asking; every other claim counts as a new
 * one, so that a run that died cannot lock the card.
 */
export async function assertRunStartedAfterTheHold(
  card: { identifier: string; releaseHeldSince: Date | null },
  ctx: ServiceContext,
  tx: Prisma.TransactionClient,
): Promise<void> {
  if (ctx.tokenDispatchRunId === undefined || card.releaseHeldSince === null) return;
  const run = await dispatchRunRepository.findById(ctx.tokenDispatchRunId, tx);
  if (run && run.startedAt < card.releaseHeldSince) throw new ReleaseHeldError(card.identifier);
}

/**
 * A card that no longer holds its pull requests back (MOTIR-13914) asks their green again
 * once this transaction commits, for it and for the other cards they deliver, which nothing
 * else would do before the next commit. Best-effort: what ended the
 * hold is stored.
 */
export function askAgainWithoutTheHold(
  card: { id: string; releaseHeldSince: Date | null; releaseOldHeads: string[] },
  ctx: ServiceContext,
): void {
  if (card.releaseHeldSince === null && card.releaseOldHeads.length === 0) return;
  deferUntilCommit(async () => {
    try {
      const open = await withWorkspaceContext(ctx, (tx) =>
        workItemDeliveryRepository.listOpenPullRequestsCarrying(card.id, tx),
      );
      for (const pr of open) {
        await promoteDeliveredCardsOnGreen({
          changeRequestId: pr.id,
          workspaceId: ctx.workspaceId,
          actorUserId: ctx.userId,
        });
      }
    } catch (err) {
      console.error('[releaseHoldEnd] could not ask again after a release hold ended', {
        workItemId: card.id,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  });
}
