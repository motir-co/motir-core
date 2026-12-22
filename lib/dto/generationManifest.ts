// DTO types for the generation manifest (Story MOTIR-8361 · MOTIR-13154).

import type { HostingUseCase } from '@/lib/hosting/vocabulary';

/** One entity or screen the run wrote. */
export interface GenerationManifestEntryDto {
  /** The writing step's stable id. */
  id: string;
  name: string;
  /** Repo-relative path of the file it was written to. */
  filePath: string;
}

export interface GenerationManifestDto {
  id: string;
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  /** The run that built it; null when none was given or the run row is gone. */
  dispatchRunId: string | null;
  /** The derived use case, in the vocabulary's spelling. */
  hostingUseCase: HostingUseCase;
  entities: GenerationManifestEntryDto[];
  screens: GenerationManifestEntryDto[];
  /** ISO-8601 write time. */
  createdAt: string;
}

export interface RecordGenerationManifestInput {
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  dispatchRunId?: string | null;
  hostingUseCase: string;
  entities: GenerationManifestEntryDto[];
  screens: GenerationManifestEntryDto[];
}
