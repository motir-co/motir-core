// Typed errors for the app's own surface (Story MOTIR-13134 · MOTIR-13451). The surface's
// read answers `null` for a build record the project does not own, and throws one of these
// when a read failed, so a caller never mistakes one for the other.

export type ProjectAppSurfaceReadErrorCode = 'credit_unavailable';

/**
 * The app's credit figure could not be read. The failure that caused it is kept as `cause`
 * for the server log; the message carries none of the gateway's own text.
 */
export class ProjectAppSurfaceReadError extends Error {
  readonly code: ProjectAppSurfaceReadErrorCode = 'credit_unavailable';

  constructor(cause: unknown) {
    super("The app's credit figure could not be read", { cause });
    this.name = 'ProjectAppSurfaceReadError';
  }
}
