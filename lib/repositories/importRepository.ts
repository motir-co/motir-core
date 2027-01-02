import { Prisma, type Import } from '@/generated/prisma/client';
import { dbRead } from '@/lib/db';

/** The row of an import no live run holds: it is not `running`, or its run last
 *  renewed it before `leaseCutoff` and is taken as dead. */
function notHeldByLiveRun(id: string, leaseCutoff: Date): Prisma.ImportWhereInput {
  return { id, OR: [{ status: { not: 'running' } }, { updatedAt: { lt: leaseCutoff } }] };
}

// Import repository — single Prisma operations on the `import` RUN table
// (Story 7.16 · MOTIR-939). Per CLAUDE.md: write methods require
// `tx: Prisma.TransactionClient`; pure reads may use the `db` singleton (an
// optional `tx` joins a surrounding transaction). NO business logic, NO
// transactions, NO DTO mapping here — the mapping/persist engine (MOTIR-941)
// owns the transaction + the create-vs-update decision; this leaf just reads
// and writes the row.
//
// Every method but `takeRun` leaves `runConnection` out: it can hold a whole CSV
// file, and only the job that runs the import reads it.

/** An import row without the connection config of its run. */
export type ImportRow = Omit<Import, 'runConnection'>;

const WITHOUT_CONNECTION = { runConnection: true } as const;

/** One pass of a run's job: the run, and the pass that owns it. */
export interface ImportRunFence {
  runId: string;
  owner: string;
}

export const importRepository = {
  /** Create an import RUN row. Born `draft` unless `status` is supplied; the
   *  counts default to 0 in the schema. A write, so `tx` is required. */
  async create(
    data: Prisma.ImportUncheckedCreateInput,
    tx: Prisma.TransactionClient,
  ): Promise<ImportRow> {
    return tx.import.create({ data, omit: WITHOUT_CONNECTION });
  },

  /** Patch an import's mutable columns in place — its `status`, the per-outcome
   *  `*Count` tallies, the confirmed `mapping`, `sourceRef`. A write, so `tx` is
   *  required. (Advancing the run's lifecycle is MOTIR-941's job; this is the
   *  single-op the engine calls.) */
  async update(
    id: string,
    data: Prisma.ImportUncheckedUpdateInput,
    tx: Prisma.TransactionClient,
  ): Promise<ImportRow> {
    return tx.import.update({ where: { id }, data, omit: WITHOUT_CONNECTION });
  },

  /** Claim an import for a new run: flip it to `running` with its counts at 0 and
   *  the run's own inputs, unless it already is and was last written at or after
   *  `leaseCutoff`. False when it was not claimed. ONE conditional UPDATE, so of
   *  two concurrent claims the second re-reads the row the first wrote and is
   *  refused. */
  async claimForRun(
    id: string,
    run: {
      runId: string;
      mapping: Prisma.InputJsonValue;
      connection: Prisma.InputJsonValue;
    },
    leaseCutoff: Date,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.import.updateMany({
      where: notHeldByLiveRun(id, leaseCutoff),
      data: {
        status: 'running',
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        mapping: run.mapping,
        runId: run.runId,
        runOwner: null,
        runConnection: run.connection,
        runProgress: Prisma.DbNull,
        stopRequestedAt: null,
      },
    });
    return count === 1;
  },

  /** Take a claimed run over for one pass of its job, and read all the run needs.
   *  Null when the run is no longer this import's, or has already ended. */
  async takeRun(
    id: string,
    fence: ImportRunFence,
    tx: Prisma.TransactionClient,
  ): Promise<Import | null> {
    const { count } = await tx.import.updateMany({
      where: { id, runId: fence.runId, status: 'running' },
      data: { runOwner: fence.owner },
    });
    return count === 1 ? tx.import.findUnique({ where: { id } }) : null;
  },

  /** Write a run's row for the pass that owns it. False, with nothing written,
   *  once another pass or another run has taken over. */
  async updateRun(
    id: string,
    fence: ImportRunFence,
    data: Prisma.ImportUncheckedUpdateManyInput,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.import.updateMany({
      where: { id, runId: fence.runId, runOwner: fence.owner },
      data,
    });
    return count === 1;
  },

  /** Store a finished preview: the confirmed mapping, the source ref and the
   *  `previewed` status, unless a live run holds the import (see `claimForRun`).
   *  False when it was not stored. ONE conditional UPDATE, so a run that claims
   *  the import while the preview reads the source keeps its `running`. */
  async savePreview(
    id: string,
    leaseCutoff: Date,
    preview: { mapping: Prisma.InputJsonValue; sourceRef: string | null; plannedCount: number },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.import.updateMany({
      where: notHeldByLiveRun(id, leaseCutoff),
      data: { ...preview, status: 'previewed' },
    });
    return count === 1;
  },

  /** What a run asks before each issue: is it still mine, was I asked to stop. */
  async findRunControl(
    id: string,
    tx: Prisma.TransactionClient,
  ): Promise<Pick<Import, 'runId' | 'runOwner' | 'stopRequestedAt'> | null> {
    return tx.import.findUnique({
      where: { id },
      select: { runId: true, runOwner: true, stopRequestedAt: true },
    });
  },

  /** Ask a running import to stop. Nothing to write when it is not running, or
   *  was asked already. */
  async requestStop(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.import.updateMany({
      where: { id, status: 'running', stopRequestedAt: null },
      data: { stopRequestedAt: new Date() },
    });
  },

  /** One import RUN by id, or null. Optional `tx` joins a surrounding
   *  transaction (the engine re-reads the run under its own tx). */
  async findById(id: string, tx?: Prisma.TransactionClient): Promise<ImportRow | null> {
    const client = tx ?? dbRead;
    return client.import.findUnique({ where: { id }, omit: WITHOUT_CONNECTION });
  },

  /** Find the most recent SUCCEEDED or PARTIALLY_FAILED import RUN for a
   *  project (the import step's completion exit check). Returns null when no
   *  import has completed for this project yet. */
  async findCompletedForProject(
    projectId: string,
    workspaceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ImportRow | null> {
    const client = tx ?? dbRead;
    return client.import.findFirst({
      where: {
        projectId,
        workspaceId,
        status: { in: ['succeeded', 'partially_failed'] },
      },
      omit: WITHOUT_CONNECTION,
      orderBy: { updatedAt: 'desc' },
    });
  },

  /** The project's newest import a live run holds: `running`, and renewed at or
   *  after `leaseCutoff`. Null when there is none. */
  async findRunningForProject(
    projectId: string,
    workspaceId: string,
    leaseCutoff: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<ImportRow | null> {
    const client = tx ?? dbRead;
    return client.import.findFirst({
      where: { projectId, workspaceId, status: 'running', updatedAt: { gte: leaseCutoff } },
      omit: WITHOUT_CONNECTION,
      orderBy: { createdAt: 'desc' },
    });
  },

  /** The project's most recent import RUN in ANY status, or null when the
   *  project has none (MOTIR-8770 — the migrate run reports it so the wizard can
   *  show an import that keeps running in the background). Ordered by
   *  `createdAt`, the column the `(projectId, createdAt)` index serves. */
  async findLatestForProject(
    projectId: string,
    workspaceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ImportRow | null> {
    const client = tx ?? dbRead;
    return client.import.findFirst({
      where: { projectId, workspaceId },
      omit: WITHOUT_CONNECTION,
      orderBy: { createdAt: 'desc' },
    });
  },
};
