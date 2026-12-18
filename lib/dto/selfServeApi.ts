import type { RawPublicSelfServeModel } from '@/lib/ai/motirAiClient';
import type { SelfServePurchaseFee } from '@/lib/selfServeApi/fee';

// DTOs for the SELF-SERVE API service (MOTIR-12938) — exactly what crosses from
// `selfServeApiService` to the surfaces that sell and manage self-serve keys (the
// API keys page, later the gateway's website). Money stays in the integer units its
// source uses: MICRO-DOLLARS (1 USD = 1,000,000) for balance, spend and quota, and
// whole CENTS for a purchase's amount, fee and total. Instants are ISO-8601 strings,
// `null` where the source has none. Formatting to dollars belongs to the caller.

/** Who is acting, and for which organization — both settled by the caller on the server. */
export interface SelfServeApiActorInput {
  actorUserId: string;
  organizationId: string;
}

export interface SelfServeBalanceDTO {
  organizationId: string;
  apiBalanceMicroUsd: number;
}

export type SelfServePurchaseStatus = 'open' | 'paid' | 'expired';

export interface SelfServePurchaseDTO {
  id: string;
  amountCents: number;
  feeCents: number;
  totalCents: number;
  status: SelfServePurchaseStatus;
  createdAt: string;
  paidAt: string | null;
}

export interface SelfServePurchasesDTO {
  purchases: SelfServePurchaseDTO[];
  nextCursor: string | null;
}

export interface SelfServeStartPurchaseInput extends SelfServeApiActorInput {
  amountCents: number;
  /** The caller's own Stripe return addresses — the service builds none. */
  successUrl: string;
  cancelUrl: string;
  idempotencyKey?: string;
}

export interface SelfServePurchaseStartDTO {
  url: string;
}

export type SelfServeFeePreviewDTO = SelfServePurchaseFee;

export interface SelfServeKeyDTO {
  keyId: number;
  name: string;
  prefix: string;
  /** The gateway's own word: active, revoked or expired today. */
  status: string;
  createdAt: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  /** `null` = any model the gateway serves. */
  models: string[] | null;
  /** The granted quota; `null` when the key has none. */
  quotaMicroUsd: number | null;
  /** The key's spend since it was created; `null` when usage could not be read. */
  quotaUsedMicroUsd: number | null;
  /** The key's spend over the last 30 days; `null` when usage could not be read. */
  spendLast30DaysMicroUsd: number | null;
}

export interface SelfServeKeyListDTO {
  keys: SelfServeKeyDTO[];
  /** True when the usage read failed: the figures above are `null`, not zero. */
  spendUnavailable: boolean;
}

export interface SelfServeMintKeyInput extends SelfServeApiActorInput {
  name: string;
  expiresAt?: Date | null;
  /** US dollars, at most six fractional digits. */
  quotaUsd?: number | null;
  /** Forwarded verbatim: a model may leave the price list while a key still names it. */
  models?: string[] | null;
}

export interface SelfServeMintedKeyDTO {
  /** The `sk-…` secret, returned ONCE. It appears in no error and no log line. */
  secret: string;
  keyId: number;
  prefix: string;
  name: string;
  expiresAt: string | null;
  quotaMicroUsd: number | null;
  models: string[] | null;
}

export interface SelfServeRevokeKeyDTO {
  keyId: number;
  /** False when the key was already revoked: a no-op success. */
  revoked: boolean;
}

export interface SelfServeModelsDTO {
  currency: 'USD';
  /** Each self-serve model with the provider's own price, as motir-ai published it. */
  models: RawPublicSelfServeModel[];
}

export interface SelfServeUsageInput extends SelfServeApiActorInput {
  from: Date;
  to: Date;
  bucket: 'day' | 'hour';
}

export interface SelfServeUsageFiguresDTO {
  costMicroUsd: number;
  tokens: number;
  calls: number;
}

export interface SelfServeUsageModelDTO extends SelfServeUsageFiguresDTO {
  model: string;
}

export interface SelfServeUsageKeyDTO extends SelfServeUsageFiguresDTO {
  /** The gateway's own key id, as motir-ai records it. */
  selfServeKeyId: string;
  /** From the organization's key list; `null` when the list holds no such key. */
  name: string | null;
  prefix: string | null;
  /** The listed key's status; `revoked` for an id the list no longer holds. */
  status: string;
  models: SelfServeUsageModelDTO[];
}

export interface SelfServeUsageDTO {
  from: string;
  to: string;
  bucket: 'day' | 'hour';
  /** Equal to motir-ai's own totals for the same window. */
  totals: SelfServeUsageFiguresDTO;
  keys: SelfServeUsageKeyDTO[];
  models: SelfServeUsageModelDTO[];
}
