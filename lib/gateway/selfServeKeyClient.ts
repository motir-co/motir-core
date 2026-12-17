import 'server-only';

import {
  GatewayRunKeyConfigError,
  GatewaySelfServeKeyConfigError,
  GatewaySelfServeKeyInvalidInputError,
  GatewaySelfServeKeyRefusedError,
  GatewaySelfServeKeyUnavailableError,
} from './errors';
import { GATEWAY_RUN_KEY_TIMEOUT_MS, gatewayBaseUrl } from './runKeyClient';

// THE MOTIR-CORE → MOTIR-GATEWAY SELF-SERVE KEY CLIENT (MOTIR-12937) — a
// SERVER-ONLY leaf primitive beside `./appKeyClient.ts`, whose shape it copies.
// It mints, lists and revokes the gateway keys an ORGANIZATION holds on the
// self-serve model API: bound to ONE motir-core org and no project, on the
// `selfserve` lane, over HTTP and nothing else.
//
// The contract is the gateway's (`controller/motir_selfserve_key.go` there):
//
//   POST   /api/motir/selfserve-keys                     {coreOrganizationId, name, expiresAt, quotaUsd, models}
//                                                        → 201 {key, keyId, prefix, coreOrganizationId, name,
//                                                               expiresAt, quotaUsd, models, lane}
//   GET    /api/motir/selfserve-keys?coreOrganizationId= → 200 {coreOrganizationId, keys: [{keyId, name, prefix,
//                                                               status, createdAt, lastUsedAt, expiresAt,
//                                                               quotaUsd, models}]}
//   DELETE /api/motir/selfserve-keys/:keyId              → 200 {keyId, revoked}
//   DELETE /api/motir/selfserve-keys?coreOrganizationId= → 200 {coreOrganizationId, revoked}
//
// authorised by `Authorization: Bearer <MOTIR_SELFSERVE_KEY_MINT_SECRET>` and
// refusing with `{ error: { code, message } }`.
//
// What differs from the tenant-app client, each forced by the gateway's code:
//   - the limits are OPTIONAL: no quota and no allow-list are `null` on the wire;
//   - `quotaUsd` is US DOLLARS on the wire, converted to micro-dollars by the
//     GATEWAY — nothing here converts it, a second conversion is a second truth;
//   - `expiresAt` goes out as unix seconds (0 = never), but comes back as the
//     row's own value, where NEVER is -1: any value at or below zero is `null`;
//   - a list call exists, and carries each key's status word VERBATIM;
//   - there are two revokes: one key, and every live key of an org.
//
// ⚠️ `MOTIR_SELFSERVE_KEY_MINT_SECRET` IS READ HERE AND NOWHERE ELSE, AT CALL TIME,
// and it is NOT the app-key or run-key secret: a leak of one must never open the
// others. Either env var unset ⇒ a config error and NO request.
//
// ⚠️ A 503 IS CLASSIFIED BY SHAPE, NOT BY CODE NAME. A 503 whose body is the
// gateway's own JSON refusal (a string `error.code`) is a definite REFUSAL — the
// gateway is up and says self-serve keys are not configured. A 503 without one (a
// load balancer's page) and every other 5xx are UNAVAILABLE.

export const MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR = 'MOTIR_SELFSERVE_KEY_MINT_SECRET';

/** The gateway's own longest key name, after trimming (`motirSelfServeNameMaxLen`). */
export const SELFSERVE_KEY_NAME_MAX_LENGTH = 30;
/** The most fractional digits of a dollar quota the gateway stores exactly. */
const QUOTA_MAX_FRACTION_DIGITS = 6;

const KEYS_PATH = '/api/motir/selfserve-keys';

function selfServeBaseUrl(): string {
  try {
    return gatewayBaseUrl();
  } catch (err) {
    if (err instanceof GatewayRunKeyConfigError) {
      throw new GatewaySelfServeKeyConfigError(err.message);
    }
    throw err;
  }
}

function selfServeMintSecret(): string {
  const secret = process.env[MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR]?.trim();
  if (!secret) {
    throw new GatewaySelfServeKeyConfigError(
      `${MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR} is not set`,
    );
  }
  return secret;
}

/** Both reads, BEFORE any request: a deployment missing either sends nothing. */
function selfServeTarget(): { url: string; secret: string } {
  return { url: selfServeBaseUrl(), secret: selfServeMintSecret() };
}

async function gatewayFetch(input: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GATEWAY_RUN_KEY_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new GatewaySelfServeKeyUnavailableError(
        `the gateway did not respond within ${GATEWAY_RUN_KEY_TIMEOUT_MS}ms`,
      );
    }
    throw new GatewaySelfServeKeyUnavailableError(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

/** Map a non-2xx answer to its typed error — see the 503 rule above. */
async function refusal(res: Response): Promise<Error> {
  let code: string | null = null;
  let message = res.statusText || `the gateway answered ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { code?: unknown; message?: unknown } } | null;
    if (typeof body?.error?.code === 'string') code = body.error.code;
    if (typeof body?.error?.message === 'string') message = body.error.message;
  } catch {
    // not JSON — keep the status line
  }
  const gatewayRefused = res.status < 500 || (res.status === 503 && code !== null);
  if (!gatewayRefused) {
    return new GatewaySelfServeKeyUnavailableError(
      `${res.status} ${code ?? 'unknown'}: ${message}`,
    );
  }
  return new GatewaySelfServeKeyRefusedError(res.status, code ?? 'unknown', message);
}

async function jsonBody(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await res.json();
    return body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function revokedCount(body: Record<string, unknown> | null): number {
  return typeof body?.['revoked'] === 'number' ? body['revoked'] : 0;
}

// ── Reading the gateway's values ────────────────────────────────────────────

/** The gateway renders "never expires" as -1 (and a request sends 0): ≤ 0 is `null`. */
function expiryOf(value: unknown): Date | null {
  return typeof value === 'number' && value > 0 ? new Date(value * 1000) : null;
}

function quotaOf(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

/** An absent, null or empty allow-list is "any model the gateway serves": `null`. */
function modelsOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const models = value.filter((m): m is string => typeof m === 'string');
  return models.length > 0 ? models : null;
}

function invalidKeyAnswer(what: string): GatewaySelfServeKeyUnavailableError {
  return new GatewaySelfServeKeyUnavailableError(`the gateway answered ${what}`);
}

// ── Input guards — only what the gateway itself refuses, and needs no clock ──

function blankOrg(coreOrganizationId: string): void {
  if (coreOrganizationId.trim() === '') {
    throw new GatewaySelfServeKeyInvalidInputError('coreOrganizationId must not be blank');
  }
}

function decimalPlaces(value: number): number {
  const text = String(value);
  if (/e/i.test(text)) return Number.POSITIVE_INFINITY;
  return text.split('.')[1]?.length ?? 0;
}

/**
 * Why the gateway would refuse these limits, or `null` when it would accept them.
 * The rules are the gateway's own (`MotirSelfServeKeyMint.validate`): a present
 * quota is positive with at most six fractional digits, and no model name is
 * blank or holds a comma (the gateway stores the list comma-joined).
 */
export function selfServeKeyLimitsProblem(
  quotaUsd: number | null | undefined,
  models: readonly string[] | null | undefined,
): string | null {
  if (quotaUsd !== null && quotaUsd !== undefined) {
    if (!Number.isFinite(quotaUsd) || quotaUsd <= 0) {
      return `quotaUsd must be a positive number of US dollars, got ${String(quotaUsd)}`;
    }
    if (decimalPlaces(quotaUsd) > QUOTA_MAX_FRACTION_DIGITS) {
      return `quotaUsd has more than ${QUOTA_MAX_FRACTION_DIGITS} fractional digits`;
    }
  }
  const bad = (models ?? []).find((m) => m.trim() === '' || m.includes(','));
  if (bad !== undefined) return `${JSON.stringify(bad)} is not a model name`;
  return null;
}

function nameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > SELFSERVE_KEY_NAME_MAX_LENGTH) {
    return `name must be 1 to ${SELFSERVE_KEY_NAME_MAX_LENGTH} characters`;
  }
  return null;
}

function keyIdGuard(keyId: number): void {
  if (!Number.isSafeInteger(keyId) || keyId <= 0) {
    throw new GatewaySelfServeKeyInvalidInputError(
      `keyId must be a positive safe integer, got ${String(keyId)}`,
    );
  }
}

// ── Mint ────────────────────────────────────────────────────────────────────

export interface MintSelfServeKeyInput {
  /** The organization the key belongs to and that pays for its calls. */
  coreOrganizationId: string;
  /** The key's label, 1 to 30 characters. */
  name: string;
  /** Optional: no expiry when absent. */
  expiresAt?: Date | null;
  /** Optional spend ceiling in US DOLLARS, sent unchanged — the gateway converts. */
  quotaUsd?: number | null;
  /** Optional allow-list — BARE gateway model ids. */
  models?: string[] | null;
}

export interface MintedSelfServeKey {
  /** The `sk-…` key, returned ONCE by the gateway. */
  key: string;
  /** The gateway's token row id — what a per-key revoke names. */
  keyId: number;
  /** The display prefix of the key. */
  prefix: string;
  coreOrganizationId: string;
  name: string;
  expiresAt: Date | null;
  quotaUsd: number | null;
  models: string[] | null;
  lane: string;
}

function mintedKey(body: Record<string, unknown> | null, input: MintSelfServeKeyInput) {
  const key = body?.['key'];
  const keyId = body?.['keyId'];
  if (typeof key !== 'string' || key.length === 0 || typeof keyId !== 'number') {
    throw invalidKeyAnswer('no key');
  }
  return {
    key,
    keyId,
    prefix: typeof body?.['prefix'] === 'string' ? body['prefix'] : '',
    coreOrganizationId:
      typeof body?.['coreOrganizationId'] === 'string'
        ? body['coreOrganizationId']
        : input.coreOrganizationId,
    name: typeof body?.['name'] === 'string' ? body['name'] : input.name.trim(),
    expiresAt: expiryOf(body?.['expiresAt']),
    quotaUsd: quotaOf(body?.['quotaUsd']),
    models: modelsOf(body?.['models']),
    lane: typeof body?.['lane'] === 'string' ? body['lane'] : 'selfserve',
  } satisfies MintedSelfServeKey;
}

/** POST /api/motir/selfserve-keys. Throws a typed {@link GatewaySelfServeKeyInvalidInputError}
 *  (nothing sent), {@link GatewaySelfServeKeyConfigError}, {@link GatewaySelfServeKeyRefusedError}
 *  or {@link GatewaySelfServeKeyUnavailableError}. */
export async function mintSelfServeKey(input: MintSelfServeKeyInput): Promise<MintedSelfServeKey> {
  blankOrg(input.coreOrganizationId);
  const problem =
    nameProblem(input.name) ?? selfServeKeyLimitsProblem(input.quotaUsd, input.models);
  if (problem !== null) throw new GatewaySelfServeKeyInvalidInputError(problem);
  const { url, secret } = selfServeTarget();
  const res = await gatewayFetch(`${url}${KEYS_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      coreOrganizationId: input.coreOrganizationId,
      name: input.name,
      expiresAt: input.expiresAt ? Math.floor(input.expiresAt.getTime() / 1000) : 0,
      quotaUsd: input.quotaUsd ?? null,
      models: input.models ?? null,
    }),
  });
  if (!res.ok) throw await refusal(res);
  return mintedKey(await jsonBody(res), input);
}

// ── List ────────────────────────────────────────────────────────────────────

export interface SelfServeKeyEntry {
  keyId: number;
  name: string;
  prefix: string;
  /** The gateway's own word, verbatim — active, revoked or expired today. */
  status: string;
  createdAt: Date | null;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  quotaUsd: number | null;
  models: string[] | null;
}

export interface SelfServeKeyList {
  coreOrganizationId: string;
  keys: SelfServeKeyEntry[];
}

function keyEntry(raw: unknown): SelfServeKeyEntry {
  const row = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (typeof row['keyId'] !== 'number' || typeof row['status'] !== 'string') {
    throw invalidKeyAnswer('a key with no id or status');
  }
  return {
    keyId: row['keyId'],
    name: typeof row['name'] === 'string' ? row['name'] : '',
    prefix: typeof row['prefix'] === 'string' ? row['prefix'] : '',
    status: row['status'],
    createdAt: expiryOf(row['createdAt']),
    lastUsedAt: expiryOf(row['lastUsedAt']),
    expiresAt: expiryOf(row['expiresAt']),
    quotaUsd: quotaOf(row['quotaUsd']),
    models: modelsOf(row['models']),
  };
}

/** GET /api/motir/selfserve-keys?coreOrganizationId=. Never carries a secret. */
export async function listSelfServeKeys(coreOrganizationId: string): Promise<SelfServeKeyList> {
  blankOrg(coreOrganizationId);
  const { url, secret } = selfServeTarget();
  const query = new URLSearchParams({ coreOrganizationId }).toString();
  const res = await gatewayFetch(`${url}${KEYS_PATH}?${query}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${secret}` },
  });
  if (!res.ok) throw await refusal(res);
  const body = await jsonBody(res);
  if (!Array.isArray(body?.['keys'])) throw invalidKeyAnswer('no `keys` list');
  return {
    coreOrganizationId:
      typeof body['coreOrganizationId'] === 'string'
        ? body['coreOrganizationId']
        : coreOrganizationId,
    keys: body['keys'].map(keyEntry),
  };
}

// ── Revoke ──────────────────────────────────────────────────────────────────

export interface RevokedSelfServeKey {
  keyId: number;
  /** `0` is a normal answer: already revoked, unknown, or another lane's row. */
  revoked: number;
}

/** DELETE /api/motir/selfserve-keys/:keyId. Throws the same typed errors. */
export async function revokeSelfServeKey(keyId: number): Promise<RevokedSelfServeKey> {
  keyIdGuard(keyId);
  const { url, secret } = selfServeTarget();
  const res = await gatewayFetch(`${url}${KEYS_PATH}/${encodeURIComponent(String(keyId))}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${secret}` },
  });
  if (!res.ok) throw await refusal(res);
  return { keyId, revoked: revokedCount(await jsonBody(res)) };
}

export interface RevokedSelfServeKeysForOrg {
  coreOrganizationId: string;
  /** How many live keys the gateway disabled. `0` is a normal answer. */
  revoked: number;
}

/**
 * DELETE /api/motir/selfserve-keys?coreOrganizationId=. Callable with no org
 * membership check, because a platform admin suspending an org is not a member.
 */
export async function revokeSelfServeKeysForOrg(
  coreOrganizationId: string,
): Promise<RevokedSelfServeKeysForOrg> {
  blankOrg(coreOrganizationId);
  const { url, secret } = selfServeTarget();
  const query = new URLSearchParams({ coreOrganizationId }).toString();
  const res = await gatewayFetch(`${url}${KEYS_PATH}?${query}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${secret}` },
  });
  if (!res.ok) throw await refusal(res);
  return { coreOrganizationId, revoked: revokedCount(await jsonBody(res)) };
}
