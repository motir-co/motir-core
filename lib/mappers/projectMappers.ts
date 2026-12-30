import type { Project, ProjectKeyAlias } from '@/generated/prisma/client';
import { levelForMode } from '@/lib/projects/accessMode';
import type { ProjectDTO } from '@/lib/dto/projects';
import { storedAssetUrl } from '@/lib/blob/referencedUrls';

// Prisma → DTO converter for the project domain. The service calls this
// just before returning so no Prisma row shape leaks across the API
// boundary.

/**
 * Map a project row to its DTO. Pass `aliases` ONLY on the details-surface path
 * (Stories 6.5.3 / 6.8) to populate the details-only fields — `createdAt` (the
 * "Created" identity row) and `previousKeys` (newest first — the repo already
 * orders them); omit it on the hot reads (switcher list, active-project) so the
 * DTO stays a single project-row projection with no alias join AND no
 * `createdAt` (the create-path shape test enforces that the hot DTO is not a raw
 * Prisma row). Absent `aliases` ⇒ both details fields left undefined ("not
 * loaded"); an empty array ⇒ `previousKeys: []` with `createdAt` populated.
 */
export function toProjectDTO(project: Project, aliases?: ProjectKeyAlias[]): ProjectDTO {
  return {
    id: project.id,
    name: project.name,
    slug: project.slug,
    identifier: project.identifier,
    archivedAt: project.archivedAt ? project.archivedAt.toISOString() : null,
    // The MODE is authoritative (Story MOTIR-6169); the deprecated level is
    // derived from it at the mapper, never read back from the column, so the two
    // cannot drift.
    accessMode: project.accessMode,
    accessLevel: levelForMode(project.accessMode),
    // The column holds an object KEY; the DTO carries an absolute URL. Resolving
    // HERE — at the DTO boundary, like every user-image mapper — is what lets the
    // stored value stay origin-free (MOTIR-2404's reason, applied to the project
    // mark). null stays null: no image means nothing is rendered.
    image: storedAssetUrl(project.image),
    onboardingRanAt: project.onboardingRanAt ? project.onboardingRanAt.toISOString() : null,
    aiGenerateExplanations: project.aiGenerateExplanations,
    prMergeMode: project.prMergeMode,
    autoTranslateWorkContent: project.autoTranslateWorkContent,
    kind: project.kind,
    phase: project.phase,
    ...(aliases
      ? {
          createdAt: project.createdAt.toISOString(),
          previousKeys: aliases.map((a) => ({
            identifier: a.identifier,
            retiredAt: a.createdAt.toISOString(),
          })),
        }
      : {}),
  };
}
