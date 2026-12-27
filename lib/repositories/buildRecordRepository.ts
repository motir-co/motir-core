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

/**
 * The columns a launch may write onto its row while it holds the claim. The expiry, the
 * expired time and the standing flag are deliberately NOT here: each has one writer below,
 * so a guarded progress write can never set one.
 */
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

/** What the Apps room reads of a running build record: its position and its app's name. */
const RUNNING_BUILD_RECORD_SELECT = {
  id: true,
  createdAt: true,
  repository: { select: { name: true } },
} satisfies Prisma.BuildRecordSelect;

export type RunningBuildRecordRow = Prisma.BuildRecordGetPayload<{
  select: typeof RUNNING_BUILD_RECORD_SELECT;
}>;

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

  /** Resolve a record by id; null when the bound workspace cannot see it. */
  async findById(id: string, tx: Prisma.TransactionClient): Promise<BuildRecord | null> {
    return tx.buildRecord.findUnique({ where: { id } });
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

  /** The newest record whose launch created this project repository row; else null. */
  async findByRepositoryId(
    repositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<BuildRecord | null> {
    return tx.buildRecord.findFirst({
      where: { repositoryId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /**
   * The record of this project repository row whose release has begun and not finished
   * (`releaseStartedAt` set, `expiredAt` null); else null.
   */
  async findReleaseInProgressByRepositoryId(
    repositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<BuildRecord | null> {
    return tx.buildRecord.findFirst({
      where: { repositoryId, releaseStartedAt: { not: null }, expiredAt: null },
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

  /**
   * One page of a project's RUNNING built apps, newest first by creation time then id, each
   * with the name of the repository row its launch created. Running is decided here and
   * nowhere else: the record is `launched`, the generation job it names `succeeded`, and the
   * app is still up (no release begun, not marked expired). `page.after` is the position of
   * the last row the caller already holds.
   */
  async listRunningByProject(
    projectId: string,
    page: { after: { createdAt: Date; id: string } | null; take: number },
    tx: Prisma.TransactionClient,
  ): Promise<RunningBuildRecordRow[]> {
    const { after, take } = page;
    return tx.buildRecord.findMany({
      where: {
        projectId,
        outcome: 'launched',
        generationJob: { is: { status: 'succeeded' } },
        releaseStartedAt: null,
        expiredAt: null,
        ...(after
          ? {
              OR: [
                { createdAt: { lt: after.createdAt } },
                { createdAt: after.createdAt, id: { lt: after.id } },
              ],
            }
          : {}),
      },
      select: RUNNING_BUILD_RECORD_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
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

  /**
   * Set or (with null) lift a record's expiry. It matches only a record whose release has not
   * begun and that is not marked expired, and a lift only one whose expiry is still set, so a
   * change arriving once the app is being taken down writes nothing and one of two racing
   * lifts does. Returns the rows moved.
   */
  async setExpiresAt(
    id: string,
    expiresAt: Date | null,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.buildRecord.updateMany({
      where: {
        id,
        expiredAt: null,
        releaseStartedAt: null,
        ...(expiresAt === null ? { expiresAt: { not: null } } : {}),
      },
      data: { expiresAt },
    });
    return result.count;
  },

  /**
   * Record that a due record's release began at `at`. It matches only a record due at that
   * instant, not marked expired and not begun already, so it and a lift never both win.
   * Returns the rows moved.
   */
  async markReleaseStarted(id: string, at: Date, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.buildRecord.updateMany({
      where: { id, expiredAt: null, releaseStartedAt: null, expiresAt: { lte: at } },
      data: { releaseStartedAt: at },
    });
    return result.count;
  },

  /** Record that the builder's standing could not be read. Returns the rows matched. */
  async setStandingUnreadable(id: string, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.buildRecord.updateMany({
      where: { id },
      data: { standingUnreadable: true },
    });
    return result.count;
  },

  /**
   * Mark a record expired at `at`. It matches only a record that is due at that instant and
   * not marked already, so a repeat or an early call moves nothing. Returns the rows moved.
   */
  async markExpired(id: string, at: Date, tx: Prisma.TransactionClient): Promise<number> {
    const result = await tx.buildRecord.updateMany({
      where: { id, expiredAt: null, expiresAt: { lte: at } },
      data: { expiredAt: at },
    });
    return result.count;
  },

  /** One workspace's records due at `now` and not marked expired, oldest due first. */
  async listDueForExpiry(
    workspaceId: string,
    now: Date,
    limit: number,
    tx: Prisma.TransactionClient,
  ): Promise<BuildRecord[]> {
    return tx.buildRecord.findMany({
      where: { workspaceId, expiredAt: null, expiresAt: { lte: now } },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  },

  /** One workspace's records that carry an expiry and are not marked expired. */
  async listExpiring(workspaceId: string, tx: Prisma.TransactionClient): Promise<BuildRecord[]> {
    return tx.buildRecord.findMany({
      where: { workspaceId, expiredAt: null, expiresAt: { not: null } },
      orderBy: { id: 'asc' },
    });
  },

  /**
   * One workspace's records that hold a gateway key and whose app is still up: not marked
   * expired and no release begun. A record with no expiry is included.
   */
  async listWithKeyRef(workspaceId: string, tx: Prisma.TransactionClient): Promise<BuildRecord[]> {
    return tx.buildRecord.findMany({
      where: {
        workspaceId,
        gatewayKeyRef: { not: null },
        expiredAt: null,
        releaseStartedAt: null,
      },
      orderBy: { id: 'asc' },
    });
  },

  /** How many of one account's records in a workspace carry an expiry and are not expired. */
  async countLiveInScope(
    userId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.buildRecord.count({
      where: { userId, workspaceId, expiredAt: null, expiresAt: { not: null } },
    });
  },
};
