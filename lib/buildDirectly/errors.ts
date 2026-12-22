// Typed errors for the build-directly launch (Story MOTIR-8363 · MOTIR-13206). The one
// per-domain error module: the build record service throws these so a raw Prisma or
// validation failure never escapes the boundary, and callers discriminate on `code`.

export type BuildRecordErrorCode = 'invalid_build_record' | 'build_record_not_found';

/**
 * The build record service refused a write: `invalid_build_record` for an outcome or input
 * it will not store, `build_record_not_found` for a progress write or a settle naming a
 * choice the bound workspace holds no record for.
 */
export class InvalidBuildRecordError extends Error {
  readonly code: BuildRecordErrorCode;
  constructor(code: BuildRecordErrorCode, message: string) {
    super(message);
    this.name = 'InvalidBuildRecordError';
    this.code = code;
  }
}

export type BuildLaunchErrorCode =
  | 'build_launch_choice_not_found'
  | 'build_launch_not_build_directly';

/**
 * The launch was handed a choice id that does not resolve in the caller's workspace, or
 * that belongs to another person. One error for both, so a forged id learns nothing.
 * Thrown before any write.
 */
export class BuildLaunchChoiceNotFoundError extends Error {
  readonly code: BuildLaunchErrorCode = 'build_launch_choice_not_found';
  constructor() {
    super('No build-directly choice with this id exists for you in this workspace.');
    this.name = 'BuildLaunchChoiceNotFoundError';
  }
}

/** The recorded pick is not the build-directly pick, so there is nothing to launch. */
export class BuildLaunchNotBuildDirectlyError extends Error {
  readonly code: BuildLaunchErrorCode = 'build_launch_not_build_directly';
  constructor() {
    super('This choice is not the build-directly pick, so it cannot be launched.');
    this.name = 'BuildLaunchNotBuildDirectlyError';
  }
}
