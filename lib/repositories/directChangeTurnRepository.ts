import type {
  DirectChangeTurn,
  DirectChangeTurnKind,
  DirectChangeTurnRole,
  Prisma,
} from '@/generated/prisma/client';

// Change-turn repository (Story MOTIR-9816 · MOTIR-13578) — single Prisma operations on
// `direct_change_turn`, a workspace tenant table under RLS: the turns of an app's one
// thread, in the order they were written. Every method takes a required `tx`. No business
// logic and no transactions: the writer that appends a turn allocates its position.

export interface DirectChangeTurnInsert {
  workspaceId: string;
  threadId: string;
  seq: number;
  role: DirectChangeTurnRole;
  kind: DirectChangeTurnKind;
  text: string;
  /** The kind's own payload: a clarifying question's questions, or a refusal's named parts. */
  detail?: Prisma.InputJsonValue;
  jobId?: string | null;
  /** Who sent a person's turn; a Motir turn has none. */
  authorUserId?: string | null;
}

export const directChangeTurnRepository = {
  /** The thread's turns in the order they were written. */
  async listByThread(threadId: string, tx: Prisma.TransactionClient): Promise<DirectChangeTurn[]> {
    return tx.directChangeTurn.findMany({ where: { threadId }, orderBy: { seq: 'asc' } });
  },

  /** Insert one turn at the position the caller allocated. */
  async insert(
    data: DirectChangeTurnInsert,
    tx: Prisma.TransactionClient,
  ): Promise<DirectChangeTurn> {
    return tx.directChangeTurn.create({ data });
  },

  /** The thread's last turn, for the next position; null for a thread with none. */
  async findLastByThread(
    threadId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectChangeTurn | null> {
    return tx.directChangeTurn.findFirst({ where: { threadId }, orderBy: { seq: 'desc' } });
  },

  /** The turn by id; null when the workspace holds none. */
  async findById(id: string, tx: Prisma.TransactionClient): Promise<DirectChangeTurn | null> {
    return tx.directChangeTurn.findUnique({ where: { id } });
  },

  /** Set a person turn's motir-ai job id. Answers how many rows moved (0 or 1). */
  async setJobId(id: string, jobId: string, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.directChangeTurn.updateMany({
      where: { id, role: 'user' },
      data: { jobId },
    });
    return result.count;
  },

  /**
   * Withdraw a person turn the send must not leave behind. Only a turn that carries no
   * job is removed, so a turn a job already answers for is never taken off the thread.
   */
  async withdrawUnsubmitted(id: string, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.directChangeTurn.deleteMany({
      where: { id, role: 'user', jobId: null },
    });
    return result.count;
  },

  /** The turn of one role that names a motir-ai job in this thread; null when none does. */
  async findByJob(
    threadId: string,
    jobId: string,
    role: DirectChangeTurnRole,
    tx: Prisma.TransactionClient,
  ): Promise<DirectChangeTurn | null> {
    return tx.directChangeTurn.findFirst({ where: { threadId, jobId, role } });
  },
};
