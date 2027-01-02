import type { Prisma, Release, ReleaseStage } from '@/generated/prisma/client';

// Data access for `release`, a project's releases (Story MOTIR-7138 · MOTIR-13851). One
// Prisma operation per method, and no rule: `releaseService` decides what is allowed and
// words every refusal.
//
// ⚠️ EVERY METHOD NAMES THE PROJECT AND THE WORKSPACE. Row-level security is only the
// backstop, and a superuser role (development and the tests) bypasses it. An id that
// belongs to another project finds nothing here. Every method also takes the caller's
// transaction, because without a bound workspace the policy answers no rows at all.

/** What a create stores: the stage is `planned` and the description empty unless given. */
export interface CreateReleaseRow {
  workspaceId: string;
  projectId: string;
  version: string;
  /** Midnight UTC of the calendar day. */
  releaseDate: Date;
  description?: string | null;
  stage?: ReleaseStage;
}

/** What an update can change: a value left out stays, and a null description clears it. */
export type UpdateReleaseRow = Partial<Omit<CreateReleaseRow, 'workspaceId' | 'projectId'>>;

export const releaseRepository = {
  /** Every release of the project in both stages, earliest first, then as created. */
  async listByProject(
    projectId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Release[]> {
    return tx.release.findMany({
      where: { projectId, workspaceId },
      orderBy: [{ releaseDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
  },

  async findById(
    id: string,
    projectId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Release | null> {
    return tx.release.findFirst({ where: { id, projectId, workspaceId } });
  },

  /** The project's releases among the given ids. */
  async findByIds(
    ids: readonly string[],
    projectId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Release[]> {
    if (ids.length === 0) return [];
    return tx.release.findMany({ where: { id: { in: [...ids] }, projectId, workspaceId } });
  },

  /** The project's releases among the given versions. */
  async findByVersions(
    versions: readonly string[],
    projectId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Release[]> {
    return tx.release.findMany({
      where: { version: { in: [...versions] }, projectId, workspaceId },
    });
  },

  /** Whether the project has a release, in either stage. */
  async existsForProject(
    projectId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const row = await tx.release.findFirst({
      where: { projectId, workspaceId },
      select: { id: true },
    });
    return row !== null;
  },

  /** Rejects with the uniqueness error (P2002) when the project already has the version. */
  async create(data: CreateReleaseRow, tx: Prisma.TransactionClient): Promise<Release> {
    return tx.release.create({ data });
  },

  /** As `create`, and with the record-not-found error (P2025) when there is no such release. */
  async update(
    id: string,
    projectId: string,
    workspaceId: string,
    data: UpdateReleaseRow,
    tx: Prisma.TransactionClient,
  ): Promise<Release> {
    return tx.release.update({ where: { id, projectId, workspaceId }, data });
  },

  /** Rejects with the record-not-found error (P2025) when there is no such release. */
  async delete(
    id: string,
    projectId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.release.delete({ where: { id, projectId, workspaceId } });
  },
};
