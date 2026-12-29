// Typed errors of the first-build generation job (Story MOTIR-8361 · MOTIR-13155).
// Kept in their own file so the route can map them without the service.

import type { GenerationRefusalCode } from './vocabulary';

/** The start was refused before anything was written, booted or enqueued. → 409 (422 for a use case) */
export class GenerationJobRefusedError extends Error {
  constructor(
    readonly code: GenerationRefusalCode,
    /** One plain-language line. */
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'GenerationJobRefusedError';
  }
}

export type GenerationReportRejectionCode =
  | 'job_not_found'
  | 'token_invalid'
  | 'job_not_running'
  | 'report_invalid';

/** A report the job refused; nothing was written. → 404 / 401 / 409 / 422 */
export class GenerationReportRejectedError extends Error {
  constructor(
    readonly code: GenerationReportRejectionCode,
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'GenerationReportRejectedError';
  }
}

export const BUILD_CONTROL_ERROR_CODES = [
  'not_permitted',
  'job_not_found',
  'job_not_running',
  'job_not_paused',
  'check_in_unavailable',
] as const;
export type BuildControlErrorCode = (typeof BUILD_CONTROL_ERROR_CODES)[number];

/**
 * A stop or a check-in answer the job did not take (MOTIR-13748); nothing was written.
 * → 403 / 404 / 409 for the rest
 */
export class BuildControlError extends Error {
  constructor(
    readonly code: BuildControlErrorCode,
    /** One plain-language line. */
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(reason, options);
    this.name = 'BuildControlError';
  }
}
