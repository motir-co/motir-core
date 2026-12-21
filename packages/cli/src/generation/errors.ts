// The typed errors the generation-rules library raises (MOTIR-13151).
//
// Two families, kept apart because the callers act on them differently: a
// REFUSAL is a decision about the derived hosting use case (the job stops with
// that reason), a LOAD ERROR is something on disk that could not be read or
// routed (the job fails). Neither spells the product's retired name for an app.

/** Why a derived hosting use case was refused. */
export type GenerationRulesRefusalCode = 'no_use_case' | 'use_case_not_served';

/** The derived use case is absent, or is a value the generator does not serve. */
export class GenerationRulesRefusalError extends Error {
  readonly code: GenerationRulesRefusalCode;
  /** The value received, for `use_case_not_served`; `null` for `no_use_case`. */
  readonly received: string | null;

  constructor(code: GenerationRulesRefusalCode, reason: string, received: string | null = null) {
    super(reason);
    this.name = 'GenerationRulesRefusalError';
    this.code = code;
    this.received = received;
  }
}

/** Why the rules could not be loaded. */
export type GenerationRulesLoadErrorCode =
  | 'contract_missing'
  | 'instructions_blank'
  | 'pack_unreadable'
  | 'pack_header_invalid'
  | 'pack_route_unknown'
  | 'pack_missing_for_use_case';

/** A pack or the copy's contract could not be read or routed; `target` names the file or value. */
export class GenerationRulesLoadError extends Error {
  readonly code: GenerationRulesLoadErrorCode;
  readonly target: string;

  constructor(
    code: GenerationRulesLoadErrorCode,
    target: string,
    reason: string,
    options?: { cause?: unknown },
  ) {
    super(`${reason} (${target})`, options);
    this.name = 'GenerationRulesLoadError';
    this.code = code;
    this.target = target;
  }
}
