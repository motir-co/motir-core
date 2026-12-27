import type { Prisma } from '@/generated/prisma/client';
import type {
  GenerationManifestDto,
  GenerationManifestEntryDto,
  RecordGenerationManifestInput,
} from '@/lib/dto/generationManifest';
import {
  GenerationManifestInvalidError,
  GenerationManifestMissingError,
  RepositoryAlreadyManifestedError,
} from '@/lib/generation/manifestErrors';
import { isHostingUseCase } from '@/lib/hosting/vocabulary';
import { toGenerationManifestDto } from '@/lib/mappers/generationManifestMappers';
import { generationManifestRepository } from '@/lib/repositories/generationManifestRepository';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// The generation manifest of a repository (Story MOTIR-8361 · MOTIR-13154).
//
// ⚠️ THE ONCE-PER-REPOSITORY REFUSAL IS THE DATABASE'S, NOT A READ-THEN-WRITE.
// `recordManifest` inserts with `ON CONFLICT ("project_repository_id") DO NOTHING`
// and reads the standing row only to NAME it in the refusal, so two concurrent
// first builds produce one manifest and one refusal. The store records the use
// case it is given; refusing an absent or unserved one is the library entry
// point's job before a run starts.

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function validateEntries(
  field: 'entities' | 'screens',
  entries: unknown,
  seenIds: Set<string>,
): GenerationManifestEntryDto[] {
  if (!Array.isArray(entries)) {
    throw new GenerationManifestInvalidError(field, `The manifest's ${field} must be a list.`);
  }
  return entries.map((entry, index): GenerationManifestEntryDto => {
    const where = `${field}[${index}]`;
    const record = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<
      string,
      unknown
    >;
    for (const key of ['id', 'name', 'filePath'] as const) {
      if (!isNonEmptyText(record[key])) {
        throw new GenerationManifestInvalidError(
          `${where}.${key}`,
          `The manifest entry ${where} needs a non-empty ${key}.`,
        );
      }
    }
    const id = record.id as string;
    if (seenIds.has(id)) {
      throw new GenerationManifestInvalidError(
        `${where}.id`,
        `The manifest entry id "${id}" is used more than once.`,
      );
    }
    seenIds.add(id);
    return { id, name: record.name as string, filePath: record.filePath as string };
  });
}

/** The standing entries of one kind, as stored. A stored value of another shape reads as none. */
function standingEntries(value: unknown): GenerationManifestEntryDto[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is GenerationManifestEntryDto =>
      typeof entry === 'object' &&
      entry !== null &&
      isNonEmptyText((entry as GenerationManifestEntryDto).id) &&
      isNonEmptyText((entry as GenerationManifestEntryDto).name),
  );
}

/**
 * One kind's reported entries with their ids settled: an entry whose name the standing
 * manifest holds under the same kind keeps the standing id, and any other keeps the id
 * it was reported with. A standing entry the report leaves out is not carried over.
 */
function keepStandingIds(
  reported: GenerationManifestEntryDto[],
  standing: GenerationManifestEntryDto[],
): GenerationManifestEntryDto[] {
  const idByName = new Map(standing.map((entry) => [entry.name, entry.id]));
  return reported.map((entry) => ({ ...entry, id: idByName.get(entry.name) ?? entry.id }));
}

export interface UpdateGenerationManifestInput {
  workspaceId: string;
  projectRepositoryId: string;
  entities: unknown;
  screens: unknown;
}

export const generationManifestService = {
  /** The repository's manifest, or null when it has none. */
  async findByRepository(
    workspaceId: string,
    projectRepositoryId: string,
  ): Promise<GenerationManifestDto | null> {
    return withWorkspaceServiceContext(workspaceId, async (tx) => {
      const row = await generationManifestRepository.findByProjectRepository(
        projectRepositoryId,
        tx,
      );
      return row ? toGenerationManifestDto(row) : null;
    });
  },

  /** Resolves when the repository has no manifest; throws {@link RepositoryAlreadyManifestedError} when it has one. Writes nothing. */
  async assertRepositoryHasNoManifest(
    workspaceId: string,
    projectRepositoryId: string,
  ): Promise<void> {
    await withWorkspaceServiceContext(workspaceId, async (tx) => {
      const row = await generationManifestRepository.findByProjectRepository(
        projectRepositoryId,
        tx,
      );
      if (row) throw new RepositoryAlreadyManifestedError(projectRepositoryId, row.id);
    });
  },

  /** Store the manifest of a first build, or refuse when the repository already has one. */
  async recordManifest(input: RecordGenerationManifestInput): Promise<GenerationManifestDto> {
    if (!isHostingUseCase(input.hostingUseCase)) {
      throw new GenerationManifestInvalidError(
        'hostingUseCase',
        `The hosting use case "${input.hostingUseCase}" is not in the vocabulary.`,
      );
    }
    const hostingUseCase = input.hostingUseCase;
    const seenIds = new Set<string>();
    const entities = validateEntries('entities', input.entities, seenIds);
    const screens = validateEntries('screens', input.screens, seenIds);

    return withWorkspaceServiceContext(input.workspaceId, async (tx: Prisma.TransactionClient) => {
      const id = await generationManifestRepository.insertIfAbsent(
        {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          projectRepositoryId: input.projectRepositoryId,
          dispatchRunId: input.dispatchRunId ?? null,
          hostingUseCase,
          entities,
          screens,
        },
        tx,
      );
      if (id === null) {
        const existing = await generationManifestRepository.findByProjectRepository(
          input.projectRepositoryId,
          tx,
        );
        throw new RepositoryAlreadyManifestedError(input.projectRepositoryId, existing?.id ?? null);
      }
      const row = await generationManifestRepository.findById(id, tx);
      return toGenerationManifestDto(row as NonNullable<typeof row>);
    });
  },

  /**
   * Write a change's manifest over the repository's own row (MOTIR-13580); never a second
   * row. The reported entries are validated as a first build's are, then merged against
   * the standing manifest so an entity or screen the change kept holds the id it had.
   * A repository with no manifest answers {@link GenerationManifestMissingError}.
   */
  async updateManifestInPlace(
    input: UpdateGenerationManifestInput,
  ): Promise<GenerationManifestDto> {
    const reportedIds = new Set<string>();
    const reportedEntities = validateEntries('entities', input.entities, reportedIds);
    const reportedScreens = validateEntries('screens', input.screens, reportedIds);

    return withWorkspaceServiceContext(input.workspaceId, async (tx: Prisma.TransactionClient) => {
      const standing = await generationManifestRepository.findByProjectRepository(
        input.projectRepositoryId,
        tx,
      );
      if (!standing) throw new GenerationManifestMissingError(input.projectRepositoryId);
      const entities = keepStandingIds(reportedEntities, standingEntries(standing.entities));
      const screens = keepStandingIds(reportedScreens, standingEntries(standing.screens));
      // A kept id may now equal another entry's: the merged manifest is checked as a whole.
      const mergedIds = new Set<string>();
      validateEntries('entities', entities, mergedIds);
      validateEntries('screens', screens, mergedIds);
      const row = await generationManifestRepository.updateEntries(
        standing.id,
        { entities, screens },
        tx,
      );
      return toGenerationManifestDto(row);
    });
  },
};
