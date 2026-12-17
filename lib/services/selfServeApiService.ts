import 'server-only';

import {
  getSelfServeBalance,
  getSelfServeUsage,
  listApiBalancePurchases,
  listPublicSelfServePrices,
  startApiBalancePurchase,
  type RawSelfServeUsage,
} from '@/lib/ai/motirAiClient';
import {
  MotirAiApiBalancePurchaseRefusedError,
  MotirAiBadRequestError,
  MotirAiConfigError,
} from '@/lib/ai/errors';
import type {
  SelfServeApiActorInput,
  SelfServeBalanceDTO,
  SelfServeFeePreviewDTO,
  SelfServeKeyDTO,
  SelfServeKeyListDTO,
  SelfServeMintKeyInput,
  SelfServeMintedKeyDTO,
  SelfServeModelsDTO,
  SelfServePurchaseStartDTO,
  SelfServePurchasesDTO,
  SelfServeRevokeKeyDTO,
  SelfServeStartPurchaseInput,
  SelfServeUsageDTO,
  SelfServeUsageInput,
  SelfServeUsageKeyDTO,
} from '@/lib/dto/selfServeApi';
import {
  GatewaySelfServeKeyConfigError,
  GatewaySelfServeKeyInvalidInputError,
  GatewaySelfServeKeyRefusedError,
} from '@/lib/gateway/errors';
import {
  listSelfServeKeys,
  mintSelfServeKey,
  revokeSelfServeKey,
  selfServeKeyLimitsProblem,
  SELFSERVE_KEY_NAME_MAX_LENGTH,
  type SelfServeKeyEntry,
} from '@/lib/gateway/selfServeKeyClient';
import { orgCan } from '@/lib/organizations/capabilities';
import { withOrgContext } from '@/lib/organizations/context';
import { OrganizationNotFoundError, OrganizationSuspendedError } from '@/lib/organizations/errors';
import { organizationRepository } from '@/lib/repositories/organizationRepository';
import { organizationsService } from '@/lib/services/organizationsService';
import { selfServePurchaseFee } from '@/lib/selfServeApi/fee';
import {
  SelfServeApiForbiddenError,
  SelfServeApiInvalidInputError,
  SelfServeApiKeyNotInOrgError,
  SelfServeApiKeyRefusedError,
  SelfServeApiPurchaseRefusedError,
  SelfServeApiUnavailableError,
  type SelfServeApiPart,
} from '@/lib/selfServeApi/errors';
import {
  SELF_SERVE_USAGE_MAX_WINDOW_DAYS,
  ZERO_FIGURES,
  keyFigures,
  keyIdsIn,
  keyModelFigures,
  modelFigures,
  sliceWindows,
  usageWindowProblem,
} from '@/lib/selfServeApi/usageWindow';

// THE SELF-SERVE API SERVICE (MOTIR-12938) — the one place the rules live for the
// two surfaces that sell and manage self-serve API keys: the API keys page in Motir
// settings and, later, the gateway's website. Every method takes the signed-in
// person and an organization id its CALLER settled on the server, never the
// settings session or the active organization, and checks for itself that the person
// is a member of that organization, holds the billing capability and is not acting
// in a suspended organization.
//
// ⚠️ IT DECIDES NO HTTP STATUS, HOLDS NO COPY AND FORMATS NO DOLLAR STRING. Every
// failure leaves as a typed error (`lib/selfServeApi/errors.ts`) that each surface
// words for itself; an unreadable figure is a typed error or a `null`, NEVER a zero
// and never an empty list. It checks no cloud availability (the page route gates
// cloud-only), reads and writes no Motir AI credit, plan or pool, writes no table
// and calls no Stripe API: its only motir-ai calls are the five self-serve ones and
// its only gateway calls are the self-serve key client's.

const DAY_MS = 86_400_000;
const RECENT_SPEND_DAYS = 30;
const MICRO_USD_PER_USD = 1_000_000;

// ── The access gate ─────────────────────────────────────────────────────────

/**
 * The three refusals the billing service already makes, plus the one it lacks:
 * a non-member is `OrganizationNotFoundError`, a member without `manageBilling` is
 * `SelfServeApiForbiddenError`, and an organization carrying `suspendedAt` is
 * `OrganizationSuspendedError`. The suspension read is this service's OWN —
 * `resolveOrgAccess` returns the role and never looks at suspension.
 */
async function assertAccess(input: SelfServeApiActorInput): Promise<void> {
  const { actorUserId, organizationId } = input;
  const access = await organizationsService.resolveOrgAccess(actorUserId, organizationId);
  if (!orgCan(access.role, 'manageBilling')) throw new SelfServeApiForbiddenError();
  const org = await withOrgContext({ userId: actorUserId, organizationId }, (tx) =>
    organizationRepository.findByIdInTx(organizationId, tx),
  );
  if (!org) throw new OrganizationNotFoundError(organizationId);
  if (org.suspendedAt) throw new OrganizationSuspendedError(org.id, org.name);
}

// ── Translating the two clients' failures, once each ────────────────────────

function unavailable(part: SelfServeApiPart, err: unknown): SelfServeApiUnavailableError {
  const configured =
    err instanceof MotirAiConfigError || err instanceof GatewaySelfServeKeyConfigError;
  return new SelfServeApiUnavailableError(
    part,
    configured ? 'not_configured' : 'unreachable',
    err instanceof Error ? err.message : String(err),
  );
}

/** A motir-ai failure → this domain's error. The purchase refusal keeps its reason. */
function fromMotirAi(err: unknown): Error {
  if (err instanceof MotirAiApiBalancePurchaseRefusedError) {
    return new SelfServeApiPurchaseRefusedError(err.reason);
  }
  if (err instanceof MotirAiBadRequestError) {
    return new SelfServeApiInvalidInputError('request', err.message);
  }
  return unavailable('motir_ai', err);
}

/** A gateway key-client failure → this domain's error. */
function fromGateway(err: unknown): Error {
  if (err instanceof GatewaySelfServeKeyRefusedError) {
    return new SelfServeApiKeyRefusedError(err.code, err.message, err.status);
  }
  if (err instanceof GatewaySelfServeKeyInvalidInputError) {
    return new SelfServeApiInvalidInputError('request', err.message);
  }
  return unavailable('gateway', err);
}

async function viaMotirAi<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw fromMotirAi(err);
  }
}

async function viaGateway<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw fromGateway(err);
  }
}

// ── Normalising what the sources answer ─────────────────────────────────────

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

/** The gateway's dollar quota → micro-dollars (it stores at most six decimals). */
const quotaMicro = (quotaUsd: number | null): number | null =>
  quotaUsd === null ? null : Math.round(quotaUsd * MICRO_USD_PER_USD);

function keyDto(
  key: SelfServeKeyEntry,
  quotaUsed: number | null,
  recent: number | null,
): SelfServeKeyDTO {
  return {
    keyId: key.keyId,
    name: key.name,
    prefix: key.prefix,
    status: key.status,
    createdAt: iso(key.createdAt),
    lastUsedAt: iso(key.lastUsedAt),
    expiresAt: iso(key.expiresAt),
    models: key.models,
    quotaMicroUsd: quotaMicro(key.quotaUsd),
    quotaUsedMicroUsd: quotaUsed,
    spendLast30DaysMicroUsd: recent,
  };
}

/**
 * Every usage read the key list needs: the whole-life span from the earliest key
 * creation to `now`, sliced into reads of at most 366 days, and the last 30 days.
 * A key has no spend before it was created, so one span serves every key. Any
 * failed read fails the lot — a partial sum is never reported as a total.
 */
async function readKeyUsage(
  organizationId: string,
  keys: readonly SelfServeKeyEntry[],
  now: Date,
): Promise<{ lifetime: RawSelfServeUsage[]; recent: RawSelfServeUsage }> {
  const recentFrom = new Date(now.getTime() - RECENT_SPEND_DAYS * DAY_MS);
  const created = keys.map((k) => k.createdAt?.getTime() ?? recentFrom.getTime());
  const spanFrom = new Date(Math.min(recentFrom.getTime(), ...created));
  const read = (from: Date, to: Date) =>
    getSelfServeUsage({
      coreOrganizationId: organizationId,
      from: from.toISOString(),
      to: to.toISOString(),
      bucket: 'day',
    });
  const lifetime: RawSelfServeUsage[] = [];
  for (const slice of sliceWindows(spanFrom, now, SELF_SERVE_USAGE_MAX_WINDOW_DAYS.day)) {
    lifetime.push(await read(slice.from, slice.to));
  }
  return { lifetime, recent: await read(recentFrom, now) };
}

function aggregateUsageKey(
  reads: readonly RawSelfServeUsage[],
  id: string,
  listed: SelfServeKeyEntry | undefined,
): SelfServeUsageKeyDTO {
  return {
    selfServeKeyId: id,
    name: listed?.name ?? null,
    prefix: listed?.prefix ?? null,
    // An id the list no longer holds is a key that is gone: answered as revoked.
    status: listed?.status ?? 'revoked',
    ...keyFigures(reads, id),
    models: keyModelFigures(reads, id),
  };
}

function actorOf(input: SelfServeApiActorInput): SelfServeApiActorInput {
  return { actorUserId: input.actorUserId, organizationId: input.organizationId };
}

function mintProblem(
  input: SelfServeMintKeyInput,
  now: Date,
): SelfServeApiInvalidInputError | null {
  const name = input.name.trim();
  if (name === '' || name.length > SELFSERVE_KEY_NAME_MAX_LENGTH) {
    return new SelfServeApiInvalidInputError(
      'name',
      `the name must be 1 to ${SELFSERVE_KEY_NAME_MAX_LENGTH} characters`,
    );
  }
  if (input.expiresAt && input.expiresAt.getTime() <= now.getTime()) {
    return new SelfServeApiInvalidInputError('expiresAt', 'the expiry must be in the future');
  }
  const limits = selfServeKeyLimitsProblem(input.quotaUsd, input.models);
  if (limits !== null) {
    return new SelfServeApiInvalidInputError(
      input.quotaUsd !== null && input.quotaUsd !== undefined && limits.startsWith('quota')
        ? 'quotaUsd'
        : 'models',
      limits,
    );
  }
  return null;
}

export const selfServeApiService = {
  /** The organization's API balance, in micro-dollars, exactly as motir-ai answered it. */
  async getBalance(input: SelfServeApiActorInput): Promise<SelfServeBalanceDTO> {
    await assertAccess(input);
    const balance = await viaMotirAi(() => getSelfServeBalance(input.organizationId));
    return { organizationId: input.organizationId, apiBalanceMicroUsd: balance.apiBalanceMicroUsd };
  },

  /** The fee and total for an amount. PURE: no request and no access check, so a form can ask while typing. */
  previewFee(amountCents: number): SelfServeFeePreviewDTO {
    return selfServePurchaseFee(amountCents);
  },

  /** One page of purchases, newest first; the limit and cursor pass through unchanged. */
  async listPurchases(
    input: SelfServeApiActorInput & { limit?: number; cursor?: string },
  ): Promise<SelfServePurchasesDTO> {
    await assertAccess(input);
    const page = await viaMotirAi(() =>
      listApiBalancePurchases({
        coreOrganizationId: input.organizationId,
        limit: input.limit,
        cursor: input.cursor,
      }),
    );
    return {
      purchases: page.purchases.map((p) => ({ ...p })),
      nextCursor: page.nextCursor,
    };
  },

  /**
   * Start buying API balance: the Stripe Checkout URL. The amount is checked here
   * with the one fee function so no Checkout is opened for one motir-ai would refuse;
   * `org_closing` is left to motir-ai and mapped when it answers.
   */
  async startPurchase(input: SelfServeStartPurchaseInput): Promise<SelfServePurchaseStartDTO> {
    await assertAccess(input);
    const fee = selfServePurchaseFee(input.amountCents);
    if (!fee.ok) throw new SelfServeApiPurchaseRefusedError(fee.reason);
    if (input.successUrl.trim() === '' || input.cancelUrl.trim() === '') {
      throw new SelfServeApiInvalidInputError(
        input.successUrl.trim() === '' ? 'successUrl' : 'cancelUrl',
        'a purchase needs its own success and cancel addresses',
      );
    }
    return viaMotirAi(() =>
      startApiBalancePurchase({
        coreOrganizationId: input.organizationId,
        amountCents: input.amountCents,
        successUrl: input.successUrl,
        cancelUrl: input.cancelUrl,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      }),
    );
  },

  /** Mint a key for the settled organization (and no project). The secret is returned once. */
  async mintKey(
    input: SelfServeMintKeyInput,
    now: Date = new Date(),
  ): Promise<SelfServeMintedKeyDTO> {
    await assertAccess(input);
    const problem = mintProblem(input, now);
    if (problem) throw problem;
    const minted = await viaGateway(() =>
      mintSelfServeKey({
        coreOrganizationId: input.organizationId,
        name: input.name,
        expiresAt: input.expiresAt,
        quotaUsd: input.quotaUsd,
        models: input.models,
      }),
    );
    return {
      secret: minted.key,
      keyId: minted.keyId,
      prefix: minted.prefix,
      name: minted.name,
      expiresAt: iso(minted.expiresAt),
      quotaMicroUsd: quotaMicro(minted.quotaUsd),
      models: minted.models,
    };
  },

  /**
   * The organization's keys with their spend. A failed GATEWAY list is thrown (the
   * keys cannot be invented); a failed USAGE read leaves the keys with their spend
   * `null` and `spendUnavailable: true` — never a zero.
   */
  async listKeys(
    input: SelfServeApiActorInput,
    now: Date = new Date(),
  ): Promise<SelfServeKeyListDTO> {
    await assertAccess(input);
    const { keys } = await viaGateway(() => listSelfServeKeys(input.organizationId));
    if (keys.length === 0) return { keys: [], spendUnavailable: false };
    try {
      const { lifetime, recent } = await readKeyUsage(input.organizationId, keys, now);
      return {
        spendUnavailable: false,
        keys: keys.map((k) =>
          keyDto(
            k,
            keyFigures(lifetime, String(k.keyId)).costMicroUsd,
            keyFigures([recent], String(k.keyId)).costMicroUsd,
          ),
        ),
      };
    } catch {
      return { keys: keys.map((k) => keyDto(k, null, null)), spendUnavailable: true };
    }
  },

  /**
   * Revoke one of the organization's own keys. An id its list does not hold is
   * refused with no revoke sent; an already-revoked one is a no-op success.
   */
  async revokeKey(
    input: SelfServeApiActorInput & { keyId: number },
  ): Promise<SelfServeRevokeKeyDTO> {
    await assertAccess(input);
    const { keys } = await viaGateway(() => listSelfServeKeys(input.organizationId));
    const key = keys.find((k) => k.keyId === input.keyId);
    if (!key) throw new SelfServeApiKeyNotInOrgError(input.keyId);
    if (key.status === 'revoked') return { keyId: input.keyId, revoked: false };
    await viaGateway(() => revokeSelfServeKey(input.keyId));
    return { keyId: input.keyId, revoked: true };
  },

  /** The self-serve models with the provider's own prices, for the allowlist picker. */
  async listModels(input: SelfServeApiActorInput): Promise<SelfServeModelsDTO> {
    await assertAccess(input);
    const prices = await viaMotirAi(() => listPublicSelfServePrices());
    return { currency: prices.currency, models: prices.models };
  },

  /**
   * Spend in micro-dollars per key id, per model and for the window, equal to
   * motir-ai's own read. Rows are joined to the organization's keys by id (best
   * effort: a key-list failure leaves them labelled by id, totals unchanged). No
   * usage is an empty state, not an error.
   */
  async getUsage(input: SelfServeUsageInput): Promise<SelfServeUsageDTO> {
    await assertAccess(input);
    const problem = usageWindowProblem(input.from, input.to, input.bucket);
    if (problem !== null) throw new SelfServeApiInvalidInputError('window', problem);
    const usage = await viaMotirAi(() =>
      getSelfServeUsage({
        coreOrganizationId: input.organizationId,
        from: input.from.toISOString(),
        to: input.to.toISOString(),
        bucket: input.bucket,
      }),
    );
    const listed = await listSelfServeKeys(input.organizationId).then(
      (list) => list.keys,
      () => [] as SelfServeKeyEntry[],
    );
    const byId = new Map(listed.map((k) => [String(k.keyId), k]));
    return {
      from: usage.from,
      to: usage.to,
      bucket: usage.bucket,
      totals: { ...(usage.totals ?? ZERO_FIGURES) },
      keys: keyIdsIn([usage]).map((id) => aggregateUsageKey([usage], id, byId.get(id))),
      models: modelFigures([usage]),
    };
  },

  /** Exposed for surfaces that build the actor from their own server-side resolution. */
  actor: actorOf,
};
