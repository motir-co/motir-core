import type { Prisma, ReleaseTrain } from '@/generated/prisma/client';
import { dbRead } from '@/lib/db';

// Data access for `release_train` and its repository claims, `release_train_repository`
// (Story MOTIR-7138 · MOTIR-13851). One Prisma operation per method: no date arithmetic,
// no refusal, no transaction. A write the database refuses rejects with the Prisma error
// unchanged, so the service can name the refusal.
//
// EVERY read carries the workspace in its own WHERE: row-level security is the backstop
// and is inert under a role that bypasses it.

const withCalendar = {
  repositories: { include: { projectRepository: true }, orderBy: { createdAt: 'asc' } },
  releases: { orderBy: { releaseDate: 'asc' } },
} satisfies Prisma.ReleaseTrainInclude;

/** A train with the repositories it claims and every release it has, by date. */
export type ReleaseTrainWithCalendar = Prisma.ReleaseTrainGetPayload<{
  include: typeof withCalendar;
}>;

export type ReleaseTrainCreateInput = Prisma.ReleaseTrainUncheckedCreateInput;
export type ReleaseTrainUpdateInput = Prisma.ReleaseTrainUncheckedUpdateInput;

export const releaseTrainRepository = {
  /** Every train of the project, archived ones included: which to show is the caller's rule. */
  async listByProject(
    projectId: string,
    workspaceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ReleaseTrainWithCalendar[]> {
    const client = tx ?? dbRead;
    return client.releaseTrain.findMany({
      where: { projectId, workspaceId },
      include: withCalendar,
      orderBy: [{ nextReleaseDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
  },

  /** One train in the same shape, or null when it is unknown or another workspace's. */
  async findById(
    id: string,
    workspaceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ReleaseTrainWithCalendar | null> {
    const client = tx ?? dbRead;
    return client.releaseTrain.findFirst({ where: { id, workspaceId }, include: withCalendar });
  },

  /**
   * Lock one train row `FOR UPDATE` (the lock-before-read-derived-update rule): an edit, a
   * pause and a top-up of one train each derive what they write from its stored releases,
   * so they run one after the other. Null when the train is unknown or another workspace's.
   */
  async lockById(
    id: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ id: string } | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "release_train"
       WHERE "id" = ${id} AND "workspace_id" = ${workspaceId}
       FOR UPDATE`;
    return rows[0] ?? null;
  },

  /**
   * The train that is not archived and already claims this repository. `excludeTrainId`
   * leaves one train out, so a train being edited never refuses itself.
   */
  async findHoldingTrainForRepository(
    projectRepoId: string,
    workspaceId: string,
    { excludeTrainId }: { excludeTrainId?: string },
    tx?: Prisma.TransactionClient,
  ): Promise<{ id: string; name: string } | null> {
    const client = tx ?? dbRead;
    return client.releaseTrain.findFirst({
      where: {
        workspaceId,
        archivedAt: null,
        repositories: { some: { projectRepositoryId: projectRepoId } },
        ...(excludeTrainId ? { id: { not: excludeTrainId } } : {}),
      },
      select: { id: true, name: true },
    });
  },

  /** Does the project hold any train row at all, an archived one included? */
  async existsForProject(
    projectId: string,
    workspaceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const row = await tx.releaseTrain.findFirst({
      where: { projectId, workspaceId },
      select: { id: true },
    });
    return row !== null;
  },

  async create(data: ReleaseTrainCreateInput, tx: Prisma.TransactionClient): Promise<ReleaseTrain> {
    return tx.releaseTrain.create({ data });
  },

  async update(
    id: string,
    data: ReleaseTrainUpdateInput,
    tx: Prisma.TransactionClient,
  ): Promise<ReleaseTrain> {
    return tx.releaseTrain.update({ where: { id }, data });
  },

  /** Claim each repository for the train. A repository another train claims rejects. */
  async addRepositories(
    trainId: string,
    workspaceId: string,
    projectRepoIds: readonly string[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.releaseTrainRepository.createMany({
      data: projectRepoIds.map((projectRepositoryId) => ({
        trainId,
        workspaceId,
        projectRepositoryId,
      })),
    });
  },

  /** Drop every claim the train holds. */
  async clearRepositories(trainId: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.releaseTrainRepository.deleteMany({ where: { trainId } });
  },
};
