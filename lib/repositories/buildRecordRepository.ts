import type {
  BuildRecord,
  BuildRecordOutcome,
  HostingUseCase,
  Prisma,
} from '@/generated/prisma/client';
import { dbRead } from '@/lib/db';

// Build-record repository (Story MOTIR-8363 · MOTIR-13206) — single Prisma operations on
// `build_record`, a workspace tenant table under RLS. Writes take a required `tx`; the
// read falls back to `dbRead` (never `db`). No business logic, no transactions, no DTO
// mapping — `buildRecordService` owns those and opens the workspace context every call
// here runs inside.

/** The columns a launch may write onto its row while it holds the claim. */
export interface BuildRecordWrite {
  projectId?: string | null;
  repositoryId?: string | null;
  hostingUseCase?: HostingUseCase | null;
  gatewayKeyRef?: number | null;
  generationJobId?: string | null;
  outcome?: BuildRecordOutcome;
  claimedAt?: Date;
  failureCode?: string | null;
  failureMessage?: string | null;
}

export const buildRecordRepository = {
  /**
   * Insert one row as `launching`, skipping (rather than failing on) a choice that already
   * has one — a unique-violation inside a Postgres transaction aborts it, so the race is
   * answered by `ON CONFLICT DO NOTHING`. Returns the number of rows written (0 or 1).
   */
  async create(
    data: {
      workspaceId: string;
      choiceId: string;
      userId: string;
      hostingUseCase: HostingUseCase | null;
      claimedAt: Date;
    },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.buildRecord.createMany({
      data: [{ ...data, outcome: 'launching' }],
      skipDuplicates: true,
    });
    return result.count;
  },

  /** Resolve a record by its choice id; null when the bound workspace cannot see it. */
  async findByChoiceId(
    choiceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<BuildRecord | null> {
    const client = tx ?? dbRead;
    return client.buildRecord.findUnique({ where: { choiceId } });
  },

  /**
   * One guarded update: it matches the choice id, the outcome and the claim timestamp the
   * caller expects, so a holder whose claim was taken over — or whose row is already
   * settled — moves nothing. Returns the number of rows moved.
   */
  async updateHeld(
    choiceId: string,
    expected: { outcome: BuildRecordOutcome; claimedAt: Date },
    data: BuildRecordWrite,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.buildRecord.updateMany({
      where: { choiceId, outcome: expected.outcome, claimedAt: expected.claimedAt },
      data,
    });
    return result.count;
  },
};
