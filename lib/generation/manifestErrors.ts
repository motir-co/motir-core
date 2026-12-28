// Typed refusals of the generation manifest store (Story MOTIR-8361 · MOTIR-13154).
// A caller maps each to its own stated reason; no raw Prisma error escapes the
// service.

/** The repository already carries a manifest from an earlier build; nothing was written. → 409 */
export class RepositoryAlreadyManifestedError extends Error {
  readonly code = 'repository_already_manifested' as const;
  readonly reason =
    'This repository already has a manifest from an earlier build; later changes go through a change request.';

  constructor(
    readonly projectRepositoryId: string,
    /** The manifest that stands, when it could be read. */
    readonly existingManifestId: string | null = null,
  ) {
    super(
      'This repository already has a manifest from an earlier build; later changes go through a change request.',
    );
    this.name = 'RepositoryAlreadyManifestedError';
  }
}

/** The record is outside its contract; `field` names what failed. Nothing was written. → 422 */
export class GenerationManifestInvalidError extends Error {
  readonly code = 'generation_manifest_invalid' as const;

  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(reason);
    this.name = 'GenerationManifestInvalidError';
  }
}

/** A change reported its manifest for a repository that holds none; nothing was written. → 409 */
export class GenerationManifestMissingError extends Error {
  readonly code = 'generation_manifest_missing' as const;

  constructor(readonly projectRepositoryId: string) {
    super('This repository has no manifest from a first build, so a change cannot update it.');
    this.name = 'GenerationManifestMissingError';
  }
}
