import type { Prisma, Release } from '@/generated/prisma/client';
import { dbRead } from '@/lib/db';

// Data access for `release`, a train's scheduled releases (Story MOTIR-7138 ·
// MOTIR-13851). One Prisma operation per method, as `releaseTrainRepository` is.

export type ReleaseCreateManyInput = Prisma.ReleaseCreateManyInput;
export type ReleaseUpdateInput = Prisma.ReleaseUncheckedUpdateInput;

export const releaseRepository = {
  /** The train's releases in both stages, soonest first. */
  async listByTrain(
    trainId: string,
    workspaceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<Release[]> {
    const client = tx ?? dbRead;
    return client.release.findMany({
      where: { trainId, workspaceId },
      orderBy: { releaseDate: 'asc' },
    });
  },

  /** A plain insert: a date the train already has rejects with the uniqueness error. */
  async createMany(
    rows: readonly ReleaseCreateManyInput[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.release.createMany({ data: [...rows] });
  },

  async update(
    id: string,
    data: ReleaseUpdateInput,
    tx: Prisma.TransactionClient,
  ): Promise<Release> {
    return tx.release.update({ where: { id }, data });
  },

  async deleteByIds(ids: readonly string[], tx: Prisma.TransactionClient): Promise<void> {
    await tx.release.deleteMany({ where: { id: { in: [...ids] } } });
  },
};
