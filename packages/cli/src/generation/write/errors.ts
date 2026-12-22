// The typed failures of the domain-code write step (MOTIR-13153), one code per
// failure it can name so the job can turn each into a stated reason. A refusal
// by the path guard and a refusal for an exhausted budget are OUTCOMES, not
// errors: the job records the refused paths and maps no-credit to its own state.

export type GenerationWriteErrorCode =
  | 'plan_unrenderable'
  | 'reply_invalid'
  | 'reply_incomplete'
  | 'banned_word'
  | 'gateway_failed'
  | 'domain_key_exists'
  | 'repository_unreadable'
  | 'write_failed'
  | 'commit_failed'
  | 'push_failed';

export class GenerationWriteError extends Error {
  readonly code: GenerationWriteErrorCode;
  /** One plain-language line. */
  readonly reason: string;

  constructor(code: GenerationWriteErrorCode, reason: string, options?: { cause?: unknown }) {
    super(reason, options);
    this.name = 'GenerationWriteError';
    this.code = code;
    this.reason = reason;
  }
}
