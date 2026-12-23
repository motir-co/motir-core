import type {
  BuildRecord,
  BuildRecordOutcome,
  HostingUseCase,
  Prisma,
} from '@/generated/prisma/client';

// Build-record repository (Story MOTIR-8363 · MOTIR-13206) — single Prisma operations on
// `build_record`, a workspace tenant table under RLS. Every method takes a required `tx`.
// No business logic, no transactions, no DTO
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
    tx: Prisma.TransactionClient,
  ): Promise<BuildRecord | null> {
    return tx.buildRecord.findUnique({ where: { choiceId } });
  },

  /** The project's build record, the newest first when it holds more than one; else null. */
  async findByProjectId(
    projectId: string,
    tx: Prisma.TransactionClient,
  ): Promise<BuildRecord | null> {
    return tx.buildRecord.findFirst({
      where: { projectId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /** The record by id, only when it belongs to `projectId`; else null. */
  async findByIdInProject(
    id: string,
    projectId: string,
    tx: Prisma.TransactionClient,
  ): Promise<BuildRecord | null> {
    return tx.buildRecord.findFirst({ where: { id, projectId } });
  },

  /** The record whose build ran this generation job; null for a job no record names. */
  async findByGenerationJobId(
    generationJobId: string,
    tx: Prisma.TransactionClient,
  ): Promise<BuildRecord | null> {
    return tx.buildRecord.findFirst({
      where: { generationJobId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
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
