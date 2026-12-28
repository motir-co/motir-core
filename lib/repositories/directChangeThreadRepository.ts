import type { DirectChangeThread, Prisma } from '@/generated/prisma/client';

// Change-thread repository (Story MOTIR-9816 · MOTIR-13578) — single Prisma operations on
// `direct_change_thread`, a workspace tenant table under RLS: one thread per app. Every
// method takes a required `tx`. No business logic and no transactions.

export const directChangeThreadRepository = {
  /** The app's thread; null before its first message. */
  async findByProjectRepository(
    projectRepositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectChangeThread | null> {
    return tx.directChangeThread.findUnique({ where: { projectRepositoryId } });
  },

  /**
   * Insert the app's thread, skipping (rather than failing on) an app that already has one
   * — a unique violation inside a Postgres transaction aborts it, so the race is answered
   * by `ON CONFLICT DO NOTHING`. Returns the rows written (0 or 1); a caller that gets 0
   * reads the standing thread with `findByProjectRepository`.
   */
  async insertIfAbsent(
    data: { workspaceId: string; projectRepositoryId: string },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.directChangeThread.createMany({ data: [data], skipDuplicates: true });
    return result.count;
  },

  /**
   * Take the thread's row lock (`SELECT … FOR UPDATE`) for the rest of the caller's
   * transaction, so two writers of one thread append one after the other and each reads
   * the other's turn before it numbers its own. Null when the bound workspace cannot see
   * the thread.
   */
  async lockById(id: string, tx: Prisma.TransactionClient): Promise<{ id: string } | null> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "direct_change_thread" WHERE "id" = ${id} FOR UPDATE
    `;
    return rows[0] ?? null;
  },
};
