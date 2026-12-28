import type {
  DirectRunCredit,
  DirectRunCreditOutcome,
  DirectRunCreditSegment,
  GenerationJobMode,
  HostingUseCase,
  Prisma,
} from '@/generated/prisma/client';

// Run-credit repository (Story MOTIR-8367 · MOTIR-13654) — single Prisma operations on
// `direct_run_credit`, a workspace tenant table under RLS. Every method takes a required
// `tx`. No business logic and no transactions.
//
// ⚠️ THE WRITES ARE GUARDED UPDATES, NEVER A READ-THEN-WRITE. A live figure only rises and
// a final one never moves, because each update says so in its `where`; two readings that
// race therefore cannot lower a figure or reopen a settled run.

/** What a new run row carries. It starts live, at no credits and with no outcome. */
export interface DirectRunCreditInsert {
  workspaceId: string;
  buildRecordId: string;
  runKind: GenerationJobMode;
  /** The run's identity: one job holds one row. */
  generationJobId: string;
  hostingUseCase: HostingUseCase;
  segment: DirectRunCreditSegment;
  /** The gateway's numeric key id, never a key value. */
  gatewayKeyRef: number | null;
}

/** The columns the cost report reads, and nothing that identifies whose run it was. */
const REPORT_COLUMNS = {
  runKind: true,
  hostingUseCase: true,
  segment: true,
  outcome: true,
  creditsSpent: true,
  isFinal: true,
} satisfies Prisma.DirectRunCreditSelect;

export type RunCreditReportRow = Prisma.DirectRunCreditGetPayload<{
  select: typeof REPORT_COLUMNS;
}>;

export const directRunCreditRepository = {
  /**
   * Insert a run's row, skipping (rather than failing on) a job that already has one: a
   * unique violation would abort the caller's transaction. Returns the rows written (0 or 1).
   */
  async createIfAbsent(data: DirectRunCreditInsert, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.directRunCredit.createMany({ data: [data], skipDuplicates: true });
    return result.count;
  },

  /** Resolve a run by id; null when the bound workspace cannot see it. */
  async findById(id: string, tx: Prisma.TransactionClient): Promise<DirectRunCredit | null> {
    return tx.directRunCredit.findUnique({ where: { id } });
  },

  /** The run a generation job is; null when it has no row the bound workspace can see. */
  async findByGenerationJobId(
    generationJobId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectRunCredit | null> {
    return tx.directRunCredit.findUnique({ where: { generationJobId } });
  },

  /** One build's runs, its first build and each change, oldest first. */
  async listByBuildRecord(
    buildRecordId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectRunCredit[]> {
    return tx.directRunCredit.findMany({
      where: { buildRecordId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  },

  /**
   * Every recorded run in every workspace, for the operator's cost report. Cross-tenant by
   * design: call it under `withSystemContext`, whose read arm on this table it relies on.
   */
  async listAllRunCreditsForReport(tx: Prisma.TransactionClient): Promise<RunCreditReportRow[]> {
    return tx.directRunCredit.findMany({ select: REPORT_COLUMNS });
  },

  /** Raise a live run's figure, only to a strictly higher one. Returns the rows moved (0 or 1). */
  async raiseIfHigher(
    id: string,
    creditsSpent: number,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.directRunCredit.updateMany({
      where: { id, isFinal: false, creditsSpent: { lt: creditsSpent } },
      data: { creditsSpent },
    });
    return result.count;
  },

  /** Record how a run ended and fix its figure, only while it is live. Returns the rows moved (0 or 1). */
  async markFinalIfLive(
    id: string,
    outcome: DirectRunCreditOutcome,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.directRunCredit.updateMany({
      where: { id, isFinal: false },
      data: { outcome, isFinal: true },
    });
    return result.count;
  },
};
