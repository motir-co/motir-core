import { Prisma, type JobRunDlq } from '@/generated/prisma/client';

// Data access for the dead-letter queue (Story 1.6 · Subtask 1.6.4). Single-op
// methods only; writes require `tx` (the 4-layer contract). jobRunsService owns
// the dead-letter transaction (write the DLQ row + flip the job_run together);
// replayDLQ (lib/jobs/dlq.ts) owns the replay transaction. The DTO mapping lives
// in lib/mappers/jobMappers.ts.

/** The last row of a batch read newest failure first. */
export interface DlqCursor {
  lastFailedAt: Date;
  id: string;
}

/** One function's unreplayed rows that sort after the cursor (`lastFailedAt` desc, `id` desc). */
function unreplayedOfFunctionAfter(opts: {
  functionId: string;
  after?: DlqCursor;
}): Prisma.JobRunDlqWhereInput {
  const { functionId, after } = opts;
  return {
    functionId,
    replayedAt: null,
    ...(after
      ? {
          OR: [
            { lastFailedAt: { lt: after.lastFailedAt } },
            { lastFailedAt: after.lastFailedAt, id: { lt: after.id } },
          ],
        }
      : {}),
  };
}

export const jobRunDlqRepository = {
  /** Read one DLQ entry by id. Used inside the replay transaction. */
  async findById(id: string, tx: Prisma.TransactionClient): Promise<JobRunDlq | null> {
    return tx.jobRunDlq.findUnique({ where: { id } });
  },

  /**
   * Insert a dead-letter row when a run exhausts its retry budget. Uses the
   * UNCHECKED create input (scalar `workspaceId` FK) for the same reason as
   * jobRunRepository.create: the writer runs under the system-admin context
   * with no workspace context, so a `connect` SELECT on `workspace` would be
   * RLS-hidden. The Postgres FK still enforces existence.
   */
  async create(
    data: Prisma.JobRunDlqUncheckedCreateInput,
    tx: Prisma.TransactionClient,
  ): Promise<JobRunDlq> {
    return tx.jobRunDlq.create({ data });
  },

  /** Stamp `replayedAt` when an operator replays the entry. */
  async update(
    id: string,
    data: Prisma.JobRunDlqUpdateInput,
    tx: Prisma.TransactionClient,
  ): Promise<JobRunDlq> {
    return tx.jobRunDlq.update({ where: { id }, data });
  },

  /**
   * The platform ledger's unreplayed dead letters (MOTIR-9984): workspace rows
   * and workspace-less rows together, newest failure first, optionally only one
   * function's. NO workspace predicate — the caller MUST supply a
   * `withSystemContext` tx, for the reason `countActiveSince` gives. `take` is
   * the per-selection cap, so a chosen function's rows are reached however old
   * they are next to every other function's.
   */
  async listUnreplayed(
    opts: { functionId?: string; take: number },
    tx: Prisma.TransactionClient,
  ): Promise<JobRunDlq[]> {
    return tx.jobRunDlq.findMany({
      where: { replayedAt: null, ...(opts.functionId ? { functionId: opts.functionId } : {}) },
      orderBy: { lastFailedAt: 'desc' },
      take: opts.take,
    });
  },

  /**
   * The platform ledger's dead letters replayed since `since`, newest failure
   * first, optionally only one function's. Same system-context requirement as
   * {@link listUnreplayed}.
   */
  async listReplayedSince(
    opts: { since: Date; functionId?: string; take: number },
    tx: Prisma.TransactionClient,
  ): Promise<JobRunDlq[]> {
    return tx.jobRunDlq.findMany({
      where: {
        replayedAt: { gte: opts.since },
        ...(opts.functionId ? { functionId: opts.functionId } : {}),
      },
      orderBy: { lastFailedAt: 'desc' },
      take: opts.take,
    });
  },

  /** How many dead letters, of every workspace and none, were replayed since `since`. */
  async countReplayedSince(
    opts: { since: Date; functionId?: string },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.jobRunDlq.count({
      where: {
        replayedAt: { gte: opts.since },
        ...(opts.functionId ? { functionId: opts.functionId } : {}),
      },
    });
  },

  /**
   * One batch of a function's unreplayed dead letters for Replay all
   * (MOTIR-9986), newest failure first, keyset-paged on (`lastFailedAt` desc,
   * `id` desc): `after` is the last row of the previous batch, so a row whose
   * replay failed (still unreplayed) is never read again by a later batch.
   * Workspace rows and workspace-less rows both; the caller MUST supply a
   * `withSystemContext` tx, for the reason `countActiveSince` gives.
   */
  async listUnreplayedIdsForFunction(
    opts: { functionId: string; take: number; after?: DlqCursor },
    tx: Prisma.TransactionClient,
  ): Promise<{ id: string; lastFailedAt: Date }[]> {
    return tx.jobRunDlq.findMany({
      where: unreplayedOfFunctionAfter(opts),
      orderBy: [{ lastFailedAt: 'desc' }, { id: 'desc' }],
      take: opts.take,
      select: { id: true, lastFailedAt: true },
    });
  },

  /**
   * One batch of a function's unreplayed dead letters, WHOLE rows, for the disposal
   * export (MOTIR-13759): the same order, cursor and system-context requirement as
   * {@link listUnreplayedIdsForFunction}. A row that arrives while the batches are
   * read is newer than the cursor, so no later batch returns it.
   */
  async listUnreplayedForFunction(
    opts: { functionId: string; take: number; after?: DlqCursor },
    tx: Prisma.TransactionClient,
  ): Promise<JobRunDlq[]> {
    return tx.jobRunDlq.findMany({
      where: unreplayedOfFunctionAfter(opts),
      orderBy: [{ lastFailedAt: 'desc' }, { id: 'desc' }],
      take: opts.take,
    });
  },

  /**
   * Delete one function's unreplayed dead letters that last failed at or before
   * `through`, and answer how many went (MOTIR-13759). A replayed row, a newer one
   * and another function's are never matched. Same system-context requirement as
   * {@link listUnreplayed}.
   */
  async deleteUnreplayedForFunction(
    opts: { functionId: string; through: Date },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const { count } = await tx.jobRunDlq.deleteMany({
      where: {
        functionId: opts.functionId,
        replayedAt: null,
        lastFailedAt: { lte: opts.through },
      },
    });
    return count;
  },

  /** How many of one function's dead letters, of every workspace and none, wait to be replayed. */
  async countUnreplayedForFunction(
    opts: { functionId: string },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.jobRunDlq.count({ where: { functionId: opts.functionId, replayedAt: null } });
  },

  /**
   * Count of ACTIVE dead-letter entries across EVERY workspace, optionally only
   * those that failed since a moment — the operator console's "Failed jobs"
   * signal (MOTIR-1167, design Panel 8's 24-hour figure).
   *
   * No workspace filter, so the caller MUST supply a `withSystemContext` tx —
   * the same requirement, for the same reason, as `jobRunRepository.listAll`:
   * that is the only RLS branch admitting the untenanted `workspace_id IS NULL`
   * rows every `system.*` job writes, and a system job dead-lettering is exactly
   * the case this signal exists to show.
   *
   * `replayedAt: null` is the same predicate the per-workspace badge uses:
   * entries an operator has already retried are not still asking for attention.
   */
  async countActiveSince(since: Date | null, tx: Prisma.TransactionClient): Promise<number> {
    return tx.jobRunDlq.count({
      where: { replayedAt: null, ...(since ? { lastFailedAt: { gte: since } } : {}) },
    });
  },

  /**
   * The STANDING depth of every job function that has any — its unreplayed
   * dead letters and the OLDEST `lastFailedAt` among them — for the depth filer
   * (MOTIR-5869). A function with no unreplayed row is absent, which is what
   * "its depth returned to zero" means to the caller.
   *
   * Deployment-wide, so the caller MUST supply a `withSystemContext` tx, for the
   * reason `countActiveSince` gives.
   */
  async standingDepthByFunction(tx: Prisma.TransactionClient): Promise<StandingDlqDepth[]> {
    const groups = await tx.jobRunDlq.groupBy({
      by: ['functionId'],
      where: { replayedAt: null },
      _count: { _all: true },
      _min: { lastFailedAt: true },
    });
    return groups.map((g) => ({
      functionId: g.functionId,
      standing: g._count._all,
      // A group exists only because it has a row, and `lastFailedAt` is NOT NULL.
      oldestLastFailedAt: g._min.lastFailedAt!,
    }));
  },

  /** ONE function's standing depth, or null when it has none — the filer's
   *  re-read under its row lock, so a queue drained since the sweep's first
   *  read is not filed about. Same system-context requirement as above. */
  async standingDepthOfFunction(
    functionId: string,
    tx: Prisma.TransactionClient,
  ): Promise<StandingDlqDepth | null> {
    const agg = await tx.jobRunDlq.aggregate({
      where: { functionId, replayedAt: null },
      _count: { _all: true },
      _min: { lastFailedAt: true },
    });
    const oldest = agg._min.lastFailedAt;
    return oldest ? { functionId, standing: agg._count._all, oldestLastFailedAt: oldest } : null;
  },
};

/** One job function's standing (unreplayed) dead letters. */
export interface StandingDlqDepth {
  functionId: string;
  standing: number;
  oldestLastFailedAt: Date;
}
