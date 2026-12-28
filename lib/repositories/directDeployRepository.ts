import type {
  DirectDeploy,
  DirectDeployFailureCode,
  DirectDeployState,
  Prisma,
} from '@/generated/prisma/client';

// Direct-deploy repository (Story MOTIR-13272 · MOTIR-13484) — single Prisma operations on
// `direct_deploy`, a workspace tenant table under RLS. Every method takes a required `tx`.
// No business logic and no transactions: the direct-deploy service decides which state may
// move where, and opens the workspace context every call here runs inside.

/** The state a guarded move writes; a failure always carries its code. */
export type DirectDeployWrite =
  | { state: Exclude<DirectDeployState, 'failed'> }
  | { state: 'failed'; failureCode: DirectDeployFailureCode; failureDetail?: string | null };

export const directDeployRepository = {
  /**
   * Insert one deploy, skipping (rather than failing on) a repository and commit that
   * already have one — a unique violation inside a Postgres transaction aborts it, so the
   * race is answered by `ON CONFLICT DO NOTHING`. Returns the rows written (0 or 1); a
   * caller that gets 0 reads the existing row with `findByCommit`.
   */
  async insertIfAbsent(
    data: {
      workspaceId: string;
      projectRepositoryId: string;
      commitSha: string;
      buildRecordId: string | null;
      requestedByUserId: string | null;
    },
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const result = await tx.directDeploy.createMany({ data: [data], skipDuplicates: true });
    return result.count;
  },

  /** The deploy of one commit of one repository; null when there is none. */
  async findByCommit(
    projectRepositoryId: string,
    commitSha: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectDeploy | null> {
    return tx.directDeploy.findUnique({
      where: { projectRepositoryId_commitSha: { projectRepositoryId, commitSha } },
    });
  },

  /** The deploys of a set of commits of one project's repositories, in one read. */
  async findByCommits(
    projectId: string,
    commitShas: readonly string[],
    tx: Prisma.TransactionClient,
  ): Promise<DirectDeploy[]> {
    return tx.directDeploy.findMany({
      where: { repository: { projectId }, commitSha: { in: [...commitShas] } },
    });
  },

  /** Resolve a deploy by id; null when the bound workspace cannot see it. */
  async findById(id: string, tx: Prisma.TransactionClient): Promise<DirectDeploy | null> {
    return tx.directDeploy.findUnique({ where: { id } });
  },

  /** The repository's newest deploy; null when it has none. */
  async findLatestByProjectRepository(
    projectRepositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectDeploy | null> {
    return tx.directDeploy.findFirst({
      where: { projectRepositoryId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /** The newest deploy of any repository of a project; null when it has none. */
  async findLatestByProject(
    projectId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectDeploy | null> {
    return tx.directDeploy.findFirst({
      where: { repository: { projectId } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /** How many of a project's deploys, but this one, are in the state. */
  async countOthersInState(
    projectId: string,
    exceptId: string,
    state: DirectDeployState,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.directDeploy.count({
      where: { repository: { projectId }, id: { not: exceptId }, state },
    });
  },

  /** The newest deploy a build's record led to; null when it led to none. */
  async findByBuildRecordId(
    buildRecordId: string,
    tx: Prisma.TransactionClient,
  ): Promise<DirectDeploy | null> {
    return tx.directDeploy.findFirst({
      where: { buildRecordId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /**
   * One guarded move: it matches the id and the state the caller expects, so a stale holder
   * moves nothing. A row leaving `failed` has its failure columns cleared in the same
   * statement. Returns the rows moved (0 or 1).
   */
  async updateHeld(
    id: string,
    expected: DirectDeployState,
    write: DirectDeployWrite,
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const failure =
      write.state === 'failed'
        ? { failureCode: write.failureCode, failureDetail: write.failureDetail ?? null }
        : { failureCode: null, failureDetail: null };
    const result = await tx.directDeploy.updateMany({
      where: { id, state: expected },
      data: { state: write.state, ...failure },
    });
    return result.count;
  },
};
