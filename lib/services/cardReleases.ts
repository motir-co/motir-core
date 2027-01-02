import type { Prisma } from '@/generated/prisma/client';
import type { CardReleaseDto } from '@/lib/dto/releases';
import { toCardReleaseDto } from '@/lib/mappers/releaseMappers';
import { workItemRepository } from '@/lib/repositories/workItemRepository';

/**
 * THE RELEASE OF EACH CARD A READ ANSWERS (Story MOTIR-7139 · MOTIR-13913), in one query for
 * all of them. A card in no release has no entry, nor has any card of a developing project.
 *
 * ⚠️ NEVER FOR A VISITOR'S LISTS: the public view of a project shows no releases, so a
 * Visitor's lists do not ask and their rows leave the field out. The one card a Visitor
 * opens does show its own (MOTIR-13915).
 */
export async function readCardReleases(
  ids: readonly string[],
  workspaceId: string,
  tx: Prisma.TransactionClient,
): Promise<CardReleases> {
  const rows = await workItemRepository.findReleasesByIds(ids, workspaceId, tx);
  return new Map(rows.map(({ id, release }) => [id, toCardReleaseDto(release)]));
}

/** What a read's rows say of their release, by the card's id. */
export type CardReleases = ReadonlyMap<string, CardReleaseDto>;

/** One row's `release`: null for a card in none, and left out when the read did not ask. */
export function releaseFieldOf(
  id: string,
  releases: CardReleases | null,
): { release?: CardReleaseDto | null } {
  return releases ? { release: releases.get(id) ?? null } : {};
}
