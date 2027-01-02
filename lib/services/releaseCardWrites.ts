import type { Prisma } from '@/generated/prisma/client';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { workItemRevisionsService } from '@/lib/services/workItemRevisionsService';
import type { TransactionBudget } from '@/lib/workspaces/context';

/**
 * A release change over hundreds of cards is a normal save (MOTIR-13913). What does not
 * batch is the move to To Do, which goes through the shared status change card by card, and
 * 100 of those outgrow the default five seconds.
 */
export const RELEASE_SAVE_BUDGET: TransactionBudget = { timeoutMs: 60_000, maxWaitMs: 10_000 };

/** One card's move from a release, or none, to another, or none. */
export interface ReleaseChange {
  workItemId: string;
  from: string | null;
  to: string | null;
  /** The parent it was added with, or, for a card taken out, had been added with. */
  addedWithId: string | null;
}

/**
 * Record a release change in each card's History, one entry per card (Story MOTIR-7139 ·
 * MOTIR-13913). Versions and the parent's key are stored as TEXT: a release can be renamed
 * or deleted and a parent deleted, and the entry must still say what happened.
 */
export async function recordReleaseChanges(
  changes: readonly ReleaseChange[],
  actorId: string,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const parentIds = new Set(changes.flatMap((c) => (c.addedWithId ? [c.addedWithId] : [])));
  const parents = await workItemRepository.findByIds([...parentIds], tx);
  const keyOf = new Map(parents.map((p) => [p.id, p.identifier]));
  await workItemRevisionsService.recordRevisions(
    changes.map(({ workItemId, from, to, addedWithId }) => ({
      workItemId,
      changedById: actorId,
      changeKind: 'updated' as const,
      diff: {
        release: { from, to, addedWith: (addedWithId && keyOf.get(addedWithId)) ?? null },
      },
    })),
    tx,
  );
}

/**
 * Take every card out of a release, done, archived and triaged ones included, before the
 * release is deleted (MOTIR-13913). A card's status and its hold stay. The caller holds the
 * project's lock, so no card can join while this runs.
 */
export async function clearReleaseOfItsCards(
  release: { id: string; version: string },
  at: { userId: string; workspaceId: string },
  tx: Prisma.TransactionClient,
): Promise<void> {
  const cards = await workItemRepository.findInRelease(release.id, at.workspaceId, tx);
  const ids = cards.map((card) => card.id);
  await workItemRepository.lockByIds(ids, tx);
  await workItemRepository.updateReleaseByIds(
    ids,
    { releaseId: null, releaseAddedByPerson: false, releaseAddedWithId: null },
    tx,
  );
  await recordReleaseChanges(
    cards.map((card) => ({
      workItemId: card.id,
      from: release.version,
      to: null,
      addedWithId: card.releaseAddedWithId,
    })),
    at.userId,
    tx,
  );
}
