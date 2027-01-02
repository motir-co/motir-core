import type { Prisma } from '@/generated/prisma/client';
import { pullRequestHead } from '@/lib/github/pullRequestHead';
import { isStillOldWork, oldHeadOf } from '@/lib/releases/releaseHold';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { workItemRepository } from '@/lib/repositories/workItemRepository';

// IS THIS PULL REQUEST HELD FOR A RELEASE? (Story MOTIR-7139 · MOTIR-13914). The one answer
// behind every reader: the promotion on green, the approve-to-merge question, the automatic
// merge, the merge an approval carries out, its retry and the merge queue's. A pull request
// waits while ONE card it delivers waits, its own card or one below it, whatever else it
// delivers.

/** Why Motir neither asks about a pull request nor merges it. */
export interface ReleaseHold {
  /** `held`: the card waits for a run. `old_work`: a run took it, and nothing new is here. */
  reason: 'held' | 'old_work';
  /** The card's `KEY-n`. */
  cardKey: string;
}

/**
 * The given pull requests that are held, by id.
 *
 * With `lock`, the cards are locked first, so a hold being saved at this moment is either
 * seen here or comes after: what a caller about to merge needs. A caller that only reads
 * leaves it out, and takes no lock its own order does not expect.
 */
export async function releaseHoldsOn(
  pullRequestIds: readonly string[],
  tx: Prisma.TransactionClient,
  { lock = false }: { lock?: boolean } = {},
): Promise<Map<string, ReleaseHold>> {
  if (lock) {
    const carried = await workItemDeliveryRepository.findCardsCarriedBy(pullRequestIds, tx);
    await workItemRepository.lockByIds([...new Set(carried.map((card) => card.id))], tx);
  }
  const holds = new Map<string, ReleaseHold>();
  const taken = new Map<string, { cardKey: string; oldHeads: string[]; on: string[] }>();
  for (const card of await workItemDeliveryRepository.findCardsCarriedBy(pullRequestIds, tx)) {
    if (card.releaseHeldSince !== null) {
      if (holds.has(card.pullRequestId)) continue;
      holds.set(card.pullRequestId, { reason: 'held', cardKey: card.identifier });
    } else if (card.releaseOldHeads.length > 0) {
      const entry = taken.get(card.id);
      if (entry) entry.on.push(card.pullRequestId);
      else {
        taken.set(card.id, {
          cardKey: card.identifier,
          oldHeads: card.releaseOldHeads,
          on: [card.pullRequestId],
        });
      }
    }
  }
  for (const [cardId, { cardKey, oldHeads, on }] of taken) {
    if (on.every((id) => holds.has(id))) continue;
    if (!isStillOldWork(oldHeads, await openPullRequestsOf(cardId, tx))) continue;
    for (const id of on) if (!holds.has(id)) holds.set(id, { reason: 'old_work', cardKey });
  }
  return holds;
}

/** The commits a card's open pull requests are at, as its hold stores them when it ends. */
export async function currentHeadsOf(
  workItemId: string,
  tx: Prisma.TransactionClient,
): Promise<string[]> {
  return (await openPullRequestsOf(workItemId, tx)).map((pr) => oldHeadOf(pr.id, pr.headSha));
}

async function openPullRequestsOf(
  workItemId: string,
  tx: Prisma.TransactionClient,
): Promise<Array<{ id: string; headSha: string | null }>> {
  const open = await workItemDeliveryRepository.listOpenPullRequestsCarrying(workItemId, tx);
  return open.map((pr) => ({ id: pr.id, headSha: pullRequestHead(pr) }));
}
