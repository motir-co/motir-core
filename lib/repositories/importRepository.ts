import { type Import, type Prisma } from '@/generated/prisma/client';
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
export const importRepository = {
  /** Create an import RUN row. Born `draft` unless `status` is supplied; the
   *  counts default to 0 in the schema. A write, so `tx` is required. */
  async create(
    data: Prisma.ImportUncheckedCreateInput,
    tx: Prisma.TransactionClient,
  ): Promise<Import> {
    return tx.import.create({ data });
  },

  /** Patch an import's mutable columns in place — its `status`, the per-outcome
   *  `*Count` tallies, the confirmed `mapping`, `sourceRef`. A write, so `tx` is
   *  required. (Advancing the run's lifecycle is MOTIR-941's job; this is the
   *  single-op the engine calls.) */
  async update(
    id: string,
    data: Prisma.ImportUncheckedUpdateInput,
    tx: Prisma.TransactionClient,
  ): Promise<Import> {
    return tx.import.update({ where: { id }, data });
  },

  /** Claim an import for a run: flip it to `running` with its counts at 0, unless
   *  it already is and was last written at or after `leaseCutoff`. False when it
   *  was not claimed. ONE conditional UPDATE, so of two concurrent claims the
   *  second re-reads the row the first wrote and is refused. */
  async claimForRun(id: string, leaseCutoff: Date, tx: Prisma.TransactionClient): Promise<boolean> {
    const { count } = await tx.import.updateMany({
      where: notHeldByLiveRun(id, leaseCutoff),
      data: {
        status: 'running',
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
      },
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
    preview: { mapping: Prisma.InputJsonValue; sourceRef: string | null },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.import.updateMany({
      where: notHeldByLiveRun(id, leaseCutoff),
      data: { ...preview, status: 'previewed' },
    });
    return count === 1;
  },

  /** One import RUN by id, or null. Optional `tx` joins a surrounding
   *  transaction (the engine re-reads the run under its own tx). */
  async findById(id: string, tx?: Prisma.TransactionClient): Promise<Import | null> {
    const client = tx ?? dbRead;
    return client.import.findUnique({ where: { id } });
  },

  /** Find the most recent SUCCEEDED or PARTIALLY_FAILED import RUN for a
   *  project (the import step's completion exit check). Returns null when no
   *  import has completed for this project yet. */
  async findCompletedForProject(
    projectId: string,
    workspaceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<Import | null> {
    const client = tx ?? dbRead;
    return client.import.findFirst({
      where: {
        projectId,
        workspaceId,
        status: { in: ['succeeded', 'partially_failed'] },
      },
      orderBy: { updatedAt: 'desc' },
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
  ): Promise<Import | null> {
    const client = tx ?? dbRead;
    return client.import.findFirst({
      where: { projectId, workspaceId },
      orderBy: { createdAt: 'desc' },
    });
  },
};
