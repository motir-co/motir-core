import type { GenerationManifest } from '@/generated/prisma/client';
import type {
  GenerationManifestDto,
  GenerationManifestEntryDto,
} from '@/lib/dto/generationManifest';

// Row → DTO for the generation manifest (Story MOTIR-8361 · MOTIR-13154). The
// service validates the entry shape on write, so the narrowing here only keeps
// what is a well-formed entry and is a no-op on anything the service wrote.

function toEntries(value: unknown): GenerationManifestEntryDto[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): GenerationManifestEntryDto[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { id, name, filePath } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof filePath !== 'string')
      return [];
    return [{ id, name, filePath }];
  });
}

export function toGenerationManifestDto(row: GenerationManifest): GenerationManifestDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    projectRepositoryId: row.projectRepositoryId,
    dispatchRunId: row.dispatchRunId,
    hostingUseCase: row.hostingUseCase,
    entities: toEntries(row.entities),
    screens: toEntries(row.screens),
    createdAt: row.createdAt.toISOString(),
  };
}
