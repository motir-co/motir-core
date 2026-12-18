// Typed errors for the SELF-SERVE API service (MOTIR-12938). Kept in their own
// file, like every other domain's, so the API keys page and the gateway website
// can map them without importing the service. None of them carries a finished
// sentence: each surface words its own. The organization domain's
// `OrganizationNotFoundError` (a non-member) and `OrganizationSuspendedError` are
// reused, not re-declared.

import type { ApiBalancePurchaseRefusalReason } from '@/lib/ai/errors';
import { SELF_SERVE_MIN_PURCHASE_CENTS } from './fee';

/** A member of the organization who does not hold the billing capability. */
export class SelfServeApiForbiddenError extends Error {
  readonly code = 'SELF_SERVE_API_FORBIDDEN' as const;
  constructor() {
    super('Self-serve API access needs an organization owner or admin.');
    this.name = 'SelfServeApiForbiddenError';
  }
}

/** Input refused before any request was sent; `field` names what was refused. */
export class SelfServeApiInvalidInputError extends Error {
  readonly code = 'SELF_SERVE_API_INVALID_INPUT' as const;
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'SelfServeApiInvalidInputError';
  }
}

/** A purchase that cannot be started, and why. */
export class SelfServeApiPurchaseRefusedError extends Error {
  readonly code = 'SELF_SERVE_API_PURCHASE_REFUSED' as const;
  /** On `below_minimum`, the smallest amount that can be bought, in cents. */
  readonly minimumCents: number | null;
  constructor(readonly reason: ApiBalancePurchaseRefusalReason) {
    super(`The API balance purchase was refused: ${reason}.`);
    this.name = 'SelfServeApiPurchaseRefusedError';
    this.minimumCents = reason === 'below_minimum' ? SELF_SERVE_MIN_PURCHASE_CENTS : null;
  }
}

/** A key id that is not one of the organization's own keys. */
export class SelfServeApiKeyNotInOrgError extends Error {
  readonly code = 'SELF_SERVE_API_KEY_NOT_IN_ORG' as const;
  constructor(readonly keyId: number) {
    super(`Key ${keyId} is not one of this organization's keys.`);
    this.name = 'SelfServeApiKeyNotInOrgError';
  }
}

/** The gateway answered and refused a key call; `gatewayCode` and its message are its own. */
export class SelfServeApiKeyRefusedError extends Error {
  readonly code = 'SELF_SERVE_API_KEY_REFUSED' as const;
  constructor(
    readonly gatewayCode: string,
    readonly gatewayMessage: string,
    readonly status: number,
  ) {
    super(`The gateway refused the key request (${status} ${gatewayCode}): ${gatewayMessage}`);
    this.name = 'SelfServeApiKeyRefusedError';
  }
}

/** Which service could not be used. */
export type SelfServeApiPart = 'gateway' | 'motir_ai';

/** Why: this deployment lacks its configuration, or the service could not be reached. */
export type SelfServeApiUnavailableKind = 'not_configured' | 'unreachable';

/** A source the answer needs is unreadable. Never read as zero, or as an empty list. */
export class SelfServeApiUnavailableError extends Error {
  readonly code = 'SELF_SERVE_API_UNAVAILABLE' as const;
  constructor(
    readonly part: SelfServeApiPart,
    readonly kind: SelfServeApiUnavailableKind,
    detail: string,
  ) {
    super(`The ${part} is unavailable (${kind}): ${detail}`);
    this.name = 'SelfServeApiUnavailableError';
  }
}
