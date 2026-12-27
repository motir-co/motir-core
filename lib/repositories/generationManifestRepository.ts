import { randomUUID } from 'node:crypto';
import type { GenerationManifest, Prisma } from '@/generated/prisma/client';
import type { GenerationManifestEntryDto } from '@/lib/dto/generationManifest';
import type { HostingUseCase } from '@/lib/hosting/vocabulary';

// Data access for `generation_manifest` (Story MOTIR-8361 · MOTIR-13154). The
// table is workspace-scoped (RLS policy `generation_manifest_active_workspace`),
// so a caller binds the workspace first (`withWorkspaceServiceContext`); on the
// `db` singleton every read is empty and every write is refused.

export interface GenerationManifestInsert {
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  dispatchRunId: string | null;
  hostingUseCase: HostingUseCase;
  entities: GenerationManifestEntryDto[];
  screens: GenerationManifestEntryDto[];
}

export const generationManifestRepository = {
  async findByProjectRepository(
    projectRepositoryId: string,
    tx: Prisma.TransactionClient,
  ): Promise<GenerationManifest | null> {
    return tx.generationManifest.findUnique({ where: { projectRepositoryId } });
  },

  /**
   * Insert the repository's manifest unless one exists, ONE statement: the unique
   * index on `project_repository_id` arbitrates two concurrent first builds inside
   * the statement, so the loser inserts nothing rather than failing. Returns the
   * new row's id, or null when the row already existed. `@default(cuid())` is
   * Prisma-side, so the INSERT supplies the id (the `hostedApplicationRepository`
   * precedent).
   */
  async insertIfAbsent(
    input: GenerationManifestInsert,
    tx: Prisma.TransactionClient,
  ): Promise<string | null> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "generation_manifest" (
        "id", "workspace_id", "project_id", "project_repository_id", "dispatch_run_id",
        "hosting_use_case", "entities", "screens", "created_at"
      )
      VALUES (
        ${randomUUID()}, ${input.workspaceId}, ${input.projectId},
        ${input.projectRepositoryId}, ${input.dispatchRunId},
        ${input.hostingUseCase}::"hosting_use_case",
        ${JSON.stringify(input.entities)}::jsonb, ${JSON.stringify(input.screens)}::jsonb, NOW()
      )
      ON CONFLICT ("project_repository_id") DO NOTHING
      RETURNING "id"
    `;
    return rows[0]?.id ?? null;
  },

  async findById(id: string, tx: Prisma.TransactionClient): Promise<GenerationManifest | null> {
    return tx.generationManifest.findUnique({ where: { id } });
  },

  /** Write a manifest row's entities and screens in place (MOTIR-13580). The row, its
   *  repository and its use case stay as they are. */
  async updateEntries(
    id: string,
    entries: { entities: GenerationManifestEntryDto[]; screens: GenerationManifestEntryDto[] },
    tx: Prisma.TransactionClient,
  ): Promise<GenerationManifest> {
    return tx.generationManifest.update({
      where: { id },
      data: {
        entities: entries.entities as unknown as Prisma.InputJsonValue,
        screens: entries.screens as unknown as Prisma.InputJsonValue,
      },
    });
  },
};
