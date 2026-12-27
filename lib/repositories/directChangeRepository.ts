import type {
  DirectChange,
  DirectChangeOutcome,
  DirectChangeRefusalCode,
  HostingUseCase,
  Prisma,
} from '@/generated/prisma/client';

// Change-record repository (Story MOTIR-9816 · MOTIR-13578) — single Prisma operations on
// `direct_change`, a workspace tenant table under RLS. Every method takes a required `tx`.
// No business logic and no transactions: the change-record service decides what a write
// means and opens the workspace context every call here runs inside.

/** What a new record carries, whoever writes it. */
export interface DirectChangeInsert {
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  requestedByUserId: string | null;
  changeText: string;
  hostingUseCase: HostingUseCase;
}

/** An exclusive keyset position: records strictly older than it are read. */
export interface DirectChangeCursor {
  createdAt: Date;
  id: string;
}

export const directChangeRepository = {
  /** Insert a confirmed request: no change job, no outcome and no credits figure yet. */
  async insertConfirmed(
    data: DirectChangeInsert,
    tx: Prisma.TransactionClient,
  ): Promise<DirectChange> {
    return tx.directChange.create({ data });
  },

  /** Insert a refused request: it ran no job, so it spent nothing. */
  async insertRefused(
    data: DirectChangeInsert & { refusalCode: DirectChangeRefusalCode },
    tx: Prisma.TransactionClient,
  ): Promise<DirectChange> {
    return tx.directChange.create({ data: { ...data, outcome: 'refused', creditsSpent: 0 } });
  },

  /**
   * Serialise the writers that attach one change job, for the rest of the caller's
   * transaction. The column's unique index is the guarantee; this lock is what lets the
   * loser of a race read the winner's row instead of failing on that index, which would
   * abort its transaction.
   */
  async lockChangeJob(generationJobId: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`direct-change-job:${generationJobId}`}, 0))`;
  },

  /** One guarded write of the change job's id, only while the record names none. Returns the rows moved (0 or 1). */
  async attachJobIfNone(
    id: string,
    generationJobId: string,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.directChange.updateMany({
      where: { id, generationJobId: null },
      data: { generationJobId },
    });
    return result.count;
  },

  /** Resolve a record by id; null when the bound workspace cannot see it. */
  async findById(id: string, tx: Prisma.TransactionClient): Promise<DirectChange | null> {
    return tx.directChange.findUnique({ where: { id } });
  },

  /** The record that names a change job; null when none does. */
  async findByGenerationJobId(
    generationJobId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectChange | null> {
    return tx.directChange.findUnique({ where: { generationJobId } });
  },

  /** The project's newest record that names a change job; null when none does. */
  async findLatestWithJobByProject(
    projectId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectChange | null> {
    return tx.directChange.findFirst({
      where: { projectId, generationJobId: { not: null } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /**
   * One page of a project's records, newest first by creation time then id. `after` is
   * exclusive. Reads `take + 1` rows so the caller can tell whether more remain.
   */
  async listPageByProject(
    projectId: string,
    after: DirectChangeCursor | null,
    take: number,
    tx: Prisma.TransactionClient,
  ): Promise<DirectChange[]> {
    return tx.directChange.findMany({
      where: {
        projectId,
        ...(after
          ? {
              OR: [
                { createdAt: { lt: after.createdAt } },
                { createdAt: after.createdAt, id: { lt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
    });
  },

  /**
   * One guarded settle: the outcome and the commit, only while the record has no outcome.
   * Returns the rows moved (0 or 1).
   */
  async settleIfUnsettled(
    id: string,
    write: { outcome: DirectChangeOutcome; commitSha: string | null },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.directChange.updateMany({
      where: { id, outcome: null },
      data: { outcome: write.outcome, commitSha: write.commitSha },
    });
    return result.count;
  },

  /**
   * One guarded refusal of a record already written: the refused outcome and its code,
   * only while the record has no outcome and no job. It spent nothing. Returns the rows
   * moved (0 or 1).
   */
  async refuseIfUnsettled(
    id: string,
    refusalCode: DirectChangeRefusalCode,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.directChange.updateMany({
      where: { id, outcome: null, generationJobId: null },
      data: { outcome: 'refused', refusalCode, creditsSpent: 0 },
    });
    return result.count;
  },

  /** One guarded move to failed, only while the record has neither a job nor an outcome. Returns the rows moved (0 or 1). */
  async failIfUnsettled(id: string, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.directChange.updateMany({
      where: { id, outcome: null, generationJobId: null },
      data: { outcome: 'failed', creditsSpent: 0 },
    });
    return result.count;
  },

  /** One guarded write of the credits figure, only while the record holds none. Returns the rows moved (0 or 1). */
  async setCreditsIfNone(
    id: string,
    creditsSpent: number,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.directChange.updateMany({
      where: { id, creditsSpent: null },
      data: { creditsSpent },
    });
    return result.count;
  },
};
