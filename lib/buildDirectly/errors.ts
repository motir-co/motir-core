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
