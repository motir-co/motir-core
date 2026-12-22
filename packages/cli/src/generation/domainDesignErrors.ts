// The typed failures and outcomes of the domain-design step (MOTIR-13152).
//
// A refusal for an exhausted budget is an OUTCOME the job maps to its
// stopped-for-no-credit state; every other failure is an error the job maps to
// its failed state. Reasons are plain language: they reach a person.

import type { DomainPlan } from './domainPlan.js';

export type DomainDesignErrorCode =
  | 'invalid_input'
  | 'gateway_not_configured'
  | 'gateway_refused'
  | 'gateway_unavailable'
  | 'invalid_reply';

/** The design step ended without a plan; `reason` is one plain-language line. */
export class DomainDesignError extends Error {
  readonly code: DomainDesignErrorCode;
  readonly reason: string;

  constructor(code: DomainDesignErrorCode, reason: string, options?: { cause?: unknown }) {
    super(reason, options);
    this.name = 'DomainDesignError';
    this.code = code;
    this.reason = reason;
  }
}

export type DomainDesignResult =
  | { outcome: 'designed'; plan: DomainPlan }
  | { outcome: 'no_credit'; reason: string };
