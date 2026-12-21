// The typed error taxonomy for the starter-extension library (MOTIR-13148).
//
// One module per domain, so a caller discriminates a failure by `code` rather
// than by message text, and a new category is added here and not invented at
// a throw site.

/** Why the copy's extension contract could not be read. */
export type ExtensionPointsErrorCode =
  | 'extension_points_missing'
  | 'missing_allowed_block'
  | 'missing_off_limits_block';

/**
 * The contract file could not be read, or one of its two path blocks is absent
 * or empty. There is no fallback list: a contract this library cannot read is a
 * refusal to write, never a guess.
 */
export class ExtensionPointsError extends Error {
  readonly code: ExtensionPointsErrorCode;
  /** The file path or the heading the library could not read. */
  readonly target: string;

  constructor(code: ExtensionPointsErrorCode, target: string, options?: { cause?: unknown }) {
    super(`${code}: ${target}`, options);
    this.name = 'ExtensionPointsError';
    this.code = code;
    this.target = target;
  }
}
