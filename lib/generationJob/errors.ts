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
