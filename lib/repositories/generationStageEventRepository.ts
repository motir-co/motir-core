import type { GenerationStage, GenerationStageEvent, Prisma } from '@/generated/prisma/client';
import { dbRead } from '@/lib/db';

// Data access for `generation_stage_event` (Story MOTIR-8361 · MOTIR-13150) — the
// ordered stream of stages a generation job reached. Single Prisma operations;
// the service owns the sequence allocation and the transaction.
//
// ⚠️ EVERY READ ORDERS BY `sequence_number`, NEVER BY `created_at` — two events
// written in the same millisecond have no order under a timestamp.
//
// The table is workspace-scoped (RLS policy `generation_stage_event_active_workspace`),
// so a caller binds the job's workspace first (`withWorkspaceServiceContext`); on
// the `db` singleton every read is empty and every write is refused.

export interface GenerationStageEventInput {
  workspaceId: string;
  generationJobId: string;
  sequenceNumber: number;
  stage: GenerationStage;
  text: string;
}

export const generationStageEventRepository = {
  /** Append one event. A racing duplicate loses on the unique `(job, sequence)` with a `P2002`. */
  async create(
    data: GenerationStageEventInput,
    tx: Prisma.TransactionClient,
  ): Promise<GenerationStageEvent> {
    return tx.generationStageEvent.create({ data });
  },

  /** The highest sequence number this job has stored, or `null` for a job with no events. */
  async maxSequenceNumber(
    generationJobId: string,
    tx: Prisma.TransactionClient,
  ): Promise<number | null> {
    const row = await tx.generationStageEvent.aggregate({
      where: { generationJobId },
      _max: { sequenceNumber: true },
    });
    return row._max.sequenceNumber;
  },

  /** The job's newest event, or its newest stored no later than `until`; null when it has none. */
  async findLast(
    generationJobId: string,
    until: Date | null,
    tx: Prisma.TransactionClient,
  ): Promise<GenerationStageEvent | null> {
    return tx.generationStageEvent.findFirst({
      where: { generationJobId, ...(until ? { createdAt: { lte: until } } : {}) },
      orderBy: { sequenceNumber: 'desc' },
    });
  },

  /** The job's events after `sinceSequence` (EXCLUSIVE; 0 reads from the first), in sequence order. */
  async listSince(
    generationJobId: string,
    sinceSequence: number,
    take: number,
    tx?: Prisma.TransactionClient,
  ): Promise<GenerationStageEvent[]> {
    const client = tx ?? dbRead;
    return client.generationStageEvent.findMany({
      where: { generationJobId, sequenceNumber: { gt: sinceSequence } },
      orderBy: { sequenceNumber: 'asc' },
      take,
    });
  },
};
