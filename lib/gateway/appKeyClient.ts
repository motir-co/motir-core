import 'server-only';

import {
  GatewayAppKeyConfigError,
  GatewayAppKeyInvalidInputError,
  GatewayAppKeyRefusedError,
  GatewayAppKeyUnavailableError,
  GatewayRunKeyConfigError,
} from './errors';
import { GATEWAY_RUN_KEY_TIMEOUT_MS, gatewayBaseUrl } from './runKeyClient';

// THE MOTIR-CORE → MOTIR-GATEWAY TENANT-APP KEY CLIENT (MOTIR-8339) — a
// SERVER-ONLY leaf primitive beside `./runKeyClient.ts`. It mints and revokes the
// gateway key a hosted tenant app holds: bound to ONE motir-core project and the
// ONE organization that pays, on the `app` lane, over HTTP and nothing else.
//
// The contract is the gateway's (`controller/motir_app_key.go` there):
//
//   POST   /api/motir/app-keys                   {projectRef, coreOrganizationId, expiresAt, quota | unlimitedQuota, models}
//                                                → 201 {key, keyId, projectRef, coreOrganizationId, expiresAt, lane}
//   DELETE /api/motir/app-keys/:keyId            → 200 {keyId, revoked}
//   DELETE /api/motir/app-keys?projectRef=<ref>  → 200 {projectRef, revoked}
//   POST   /api/motir/app-keys/:keyId/unlimited  → 200 {keyId, updated}
//   GET    /api/motir/app-keys/:keyId/usage      → 200 {keyId, usedQuota, remainingQuota}
//   GET    /api/motir/app-keys/:keyId/debit?from=&to=
//                                                → 200 {keyId, from, to, debitedQuota}
//
// authorised by `Authorization: Bearer <MOTIR_APP_KEY_MINT_SECRET>` and refusing
// with `{ error: { code, message } }`. `expiresAt`, `from` and `to` are UNIX SECONDS.
//
// ⚠️ THE LIMITS ARE REQUIRED (MOTIR-8341), AND THE QUOTA HAS TWO FORMS
// (MOTIR-13554). Every key carries a non-empty `models` allow-list, and either a
// finite `quota` (a positive integer in the gateway's own quota units) or no
// quota ceiling at all. A `quota` of `null` here is the no-ceiling form: the body
// then carries `unlimitedQuota: true` and no `quota`, and the key's only spend
// ceiling is the paying organization's credit. A number is sent as `quota`, with
// no `unlimitedQuota`, exactly as before — so a gateway that predates the flag
// refuses a no-ceiling mint (it reads no quota) instead of minting one. Nothing
// here picks a default for either limit: the caller chooses the values and
// converts the units. A value the gateway would refuse is refused HERE with no
// request (`GatewayAppKeyInvalidInputError`), by the gateway's own rules.
//
// ⚠️ `MOTIR_APP_KEY_MINT_SECRET` IS READ HERE AND NOWHERE ELSE, AT CALL TIME, and
// it is NOT the run-key secret: a leak of one must never open the other. Either
// env var unset ⇒ a config error and NO request.
//
// ⚠️ A 503 IS CLASSIFIED BY SHAPE, NOT BY CODE NAME. A 503 whose body is the
// gateway's own JSON refusal (a string `error.code`) is a definite REFUSAL — the
// gateway is up and says app keys are not configured. A 503 without one (a load
// balancer's page) and every other 5xx are UNAVAILABLE.

export const MOTIR_APP_KEY_MINT_SECRET_ENV_VAR = 'MOTIR_APP_KEY_MINT_SECRET';

function appKeyBaseUrl(): string {
  try {
    return gatewayBaseUrl();
  } catch (err) {
    if (err instanceof GatewayRunKeyConfigError) throw new GatewayAppKeyConfigError(err.message);
    throw err;
  }
}

function appKeyMintSecret(): string {
  const secret = process.env[MOTIR_APP_KEY_MINT_SECRET_ENV_VAR]?.trim();
  if (!secret) {
    throw new GatewayAppKeyConfigError(`${MOTIR_APP_KEY_MINT_SECRET_ENV_VAR} is not set`);
  }
  return secret;
}

/** Both reads, BEFORE any request: a deployment missing either sends nothing. */
function appKeyTarget(): { url: string; secret: string } {
  return { url: appKeyBaseUrl(), secret: appKeyMintSecret() };
}

async function gatewayFetch(input: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GATEWAY_RUN_KEY_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new GatewayAppKeyUnavailableError(
        `the gateway did not respond within ${GATEWAY_RUN_KEY_TIMEOUT_MS}ms`,
      );
    }
    throw new GatewayAppKeyUnavailableError(err instanceof Error ? err.message : String(err));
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
    return new GatewayAppKeyUnavailableError(`${res.status} ${code ?? 'unknown'}: ${message}`);
  }
  return new GatewayAppKeyRefusedError(res.status, code ?? 'unknown', message);
}

async function jsonBody(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await res.json();
    return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function revokedCount(body: Record<string, unknown> | null): number {
  return typeof body?.['revoked'] === 'number' ? body['revoked'] : 0;
}

function updatedCount(body: Record<string, unknown> | null): number {
  return typeof body?.['updated'] === 'number' ? body['updated'] : 0;
}

export interface MintGatewayAppKeyInput {
  /** The motir-core project id the key is bound to. */
  projectRef: string;
  /** The organization that pays for the key's usage. */
  coreOrganizationId: string;
  /** Required: there is no never-expiring app key. */
  expiresAt: Date;
  /**
   * Required: the key's spend ceiling, a positive safe integer in gateway quota
   * units — or `null` for a key with NO ceiling of its own, whose only spend limit
   * is the paying organization's credit.
   */
  quota: number | null;
  /** Required and non-empty: the key's model allow-list — BARE gateway ids. */
  models: string[];
}

/**
 * Why the gateway would refuse these limits, or `null` when it would accept them.
 * The rules are the gateway's own (`MotirAppKeyMint.validate`): a positive integer
 * quota or `null` (no ceiling), a non-empty list, and no model name that is blank
 * or holds a comma (the gateway stores the list comma-joined). The list is
 * checked in both quota forms.
 */
export function appKeyLimitsProblem(
  quota: number | null,
  models: readonly string[],
): string | null {
  if (quota !== null && (!Number.isSafeInteger(quota) || quota <= 0)) {
    return `quota must be a positive safe integer, got ${String(quota)}`;
  }
  if (models.length === 0) return 'models must name at least one model';
  const bad = models.find((m) => m.trim() === '' || m.includes(','));
  if (bad !== undefined) return `${JSON.stringify(bad)} is not a model name`;
  return null;
}

export interface MintedGatewayAppKey {
  /** The `sk-…` key, returned ONCE by the gateway. */
  key: string;
  /** The gateway's token row id — what a per-key revoke (rotation) names. */
  keyId: number;
  projectRef: string;
  coreOrganizationId: string;
  expiresAt: Date;
  lane: string;
}

/** POST /api/motir/app-keys. Throws a typed {@link GatewayAppKeyInvalidInputError}
 *  (nothing sent), {@link GatewayAppKeyConfigError}, {@link GatewayAppKeyRefusedError}
 *  or {@link GatewayAppKeyUnavailableError}. */
export async function mintGatewayAppKey(
  input: MintGatewayAppKeyInput,
): Promise<MintedGatewayAppKey> {
  const problem = appKeyLimitsProblem(input.quota, input.models);
  if (problem !== null) throw new GatewayAppKeyInvalidInputError(problem);
  const { url, secret } = appKeyTarget();
  const res = await gatewayFetch(`${url}/api/motir/app-keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      projectRef: input.projectRef,
      coreOrganizationId: input.coreOrganizationId,
      expiresAt: Math.floor(input.expiresAt.getTime() / 1000),
      // One or the other, never both: the finite body is the one that always shipped.
      ...(input.quota === null ? { unlimitedQuota: true } : { quota: input.quota }),
      models: input.models,
    }),
  });
  if (!res.ok) throw await refusal(res);
  const body = await jsonBody(res);
  const key = body?.['key'];
  const keyId = body?.['keyId'];
  if (typeof key !== 'string' || key.length === 0 || typeof keyId !== 'number') {
    throw new GatewayAppKeyUnavailableError('the gateway minted no key');
  }
  const expiresAt = body?.['expiresAt'];
  return {
    key,
    keyId,
    projectRef: typeof body?.['projectRef'] === 'string' ? body['projectRef'] : input.projectRef,
    coreOrganizationId:
      typeof body?.['coreOrganizationId'] === 'string'
        ? body['coreOrganizationId']
        : input.coreOrganizationId,
    expiresAt: typeof expiresAt === 'number' ? new Date(expiresAt * 1000) : input.expiresAt,
    lane: typeof body?.['lane'] === 'string' ? body['lane'] : 'app',
  };
}

export interface RevokedGatewayAppKey {
  keyId: number;
  /** `0` is a normal answer: the key was already revoked. */
  revoked: number;
}

/** DELETE /api/motir/app-keys/:keyId. Throws the same three typed errors. */
export async function revokeGatewayAppKey(keyId: number): Promise<RevokedGatewayAppKey> {
  const { url, secret } = appKeyTarget();
  const res = await gatewayFetch(`${url}/api/motir/app-keys/${encodeURIComponent(String(keyId))}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${secret}` },
  });
  if (!res.ok) throw await refusal(res);
  return { keyId, revoked: revokedCount(await jsonBody(res)) };
}

export interface RevokedGatewayAppKeysForProject {
  projectRef: string;
  /** How many live keys the gateway disabled. `0` is a normal answer. */
  revoked: number;
}

/** DELETE /api/motir/app-keys?projectRef=. Throws the same three typed errors. */
export async function revokeGatewayAppKeysForProject(
  projectRef: string,
): Promise<RevokedGatewayAppKeysForProject> {
  const { url, secret } = appKeyTarget();
  const query = new URLSearchParams({ projectRef }).toString();
  const res = await gatewayFetch(`${url}/api/motir/app-keys?${query}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${secret}` },
  });
  if (!res.ok) throw await refusal(res);
  return { projectRef, revoked: revokedCount(await jsonBody(res)) };
}

export interface LiftedGatewayAppKey {
  keyId: number;
  /** How many key rows the gateway changed. `0` is a normal answer: the key already
   *  carries no ceiling, is revoked or is unknown. */
  updated: number;
}

/**
 * POST /api/motir/app-keys/:keyId/unlimited (MOTIR-13555): lift the quota ceiling of one
 * existing app key in place. The key, its id, its expiry and its allow-list stay as minted,
 * so the app holding it keeps working. Sends no body. Throws the same three typed errors.
 */
export async function liftGatewayAppKeyQuota(keyId: number): Promise<LiftedGatewayAppKey> {
  const { url, secret } = appKeyTarget();
  const res = await gatewayFetch(
    `${url}/api/motir/app-keys/${encodeURIComponent(String(keyId))}/unlimited`,
    { method: 'POST', headers: { Authorization: `Bearer ${secret}` } },
  );
  if (!res.ok) throw await refusal(res);
  return { keyId, updated: updatedCount(await jsonBody(res)) };
}

export interface GatewayAppKeySpend {
  keyId: number;
  /** What the key has spent so far, in gateway quota units. */
  usedQuota: number;
  /** What the key may still spend, in gateway quota units; it can be zero or below. */
  remainingQuota: number;
  /**
   * True for a key with no ceiling. Its `remainingQuota` is then only what the row holds and
   * is NOT a budget, so the two figures must never be added into a cap.
   */
  unlimitedQuota: boolean;
}

/**
 * GET /api/motir/app-keys/:keyId/usage (MOTIR-13451): the recorded debit and the remaining
 * quota of one app key, as the gateway stores them, and whether the key has a ceiling. It
 * answers those and nothing else, never the key, and writes nothing. Only a literal `true`
 * reads as no ceiling. A 200 without both numbers is UNAVAILABLE, as a
 * mint without a key is. Throws the same three typed errors.
 */
export async function readGatewayAppKeySpend(keyId: number): Promise<GatewayAppKeySpend> {
  const { url, secret } = appKeyTarget();
  const res = await gatewayFetch(
    `${url}/api/motir/app-keys/${encodeURIComponent(String(keyId))}/usage`,
    { method: 'GET', headers: { Authorization: `Bearer ${secret}` } },
  );
  if (!res.ok) throw await refusal(res);
  const body = await jsonBody(res);
  const usedQuota = body?.['usedQuota'];
  const remainingQuota = body?.['remainingQuota'];
  if (!Number.isFinite(usedQuota) || !Number.isFinite(remainingQuota)) {
    throw new GatewayAppKeyUnavailableError('the gateway answered no usage figures');
  }
  return {
    keyId,
    usedQuota: usedQuota as number,
    remainingQuota: remainingQuota as number,
    unlimitedQuota: body?.['unlimitedQuota'] === true,
  };
}

/** The stretch of time one run took, as its own job records it. */
export interface GatewayAppKeyRunBound {
  /** When the run's job started; inclusive. */
  from: Date;
  /** When it ended; exclusive. `null` while the run is live: the moment of the call. */
  to: Date | null;
}

export interface GatewayAppKeyRunDebit {
  keyId: number;
  /** What the gateway debited from the key over the bound, in gateway quota units. */
  debitedQuota: number;
}

const isDate = (value: unknown): value is Date =>
  value instanceof Date && !Number.isNaN(value.getTime());

/** Why this read cannot be asked, or `null` when it can. `to` is the end already resolved. */
function runDebitProblem(keyId: number, from: Date, to: Date, now: Date): string | null {
  if (!Number.isSafeInteger(keyId) || keyId <= 0) {
    return `keyId must be a positive safe integer, got ${String(keyId)}`;
  }
  if (!isDate(from)) return 'from must be a valid date';
  if (!isDate(to)) return 'to must be a valid date or null';
  if (from.getTime() < 0) return 'from must not be before the Unix epoch';
  // The gateway accepts a future end. A figure for time that has not passed would read as
  // a finished run's cost while the run still spends, so it is refused here.
  if (to.getTime() > now.getTime()) return 'to must not be in the future';
  if (to.getTime() <= from.getTime()) return 'to must be after from';
  return null;
}

/** The debit of a 200, or `null` when it answers another key or window, or no figure. */
function debitOf(
  body: Record<string, unknown> | null,
  sent: { keyId: number; from: number; to: number },
): number | null {
  const echoed =
    body?.['keyId'] === sent.keyId && body['from'] === sent.from && body['to'] === sent.to;
  const debited = body?.['debitedQuota'];
  return echoed && Number.isSafeInteger(debited) && (debited as number) >= 0
    ? (debited as number)
    : null;
}

/**
 * GET /api/motir/app-keys/:keyId/debit (MOTIR-13655): what the gateway debited from one app
 * key while ONE run took place. {@link readGatewayAppKeySpend} is the key's lifetime total
 * over every run and the live app, so it is never a run's figure and never a fallback here.
 *
 * The gateway stamps a debit with the whole second it was recorded in, so the bound is
 * rounded INWARD to whole seconds: every second asked for lies inside the run, and the live
 * app's calls from before it started or after it ended cannot enter the figure. A bound that
 * holds no whole second is zero with no request. The live app's own calls DURING a change
 * run are on the same key and are in the figure.
 *
 * It keeps nothing between calls and converts nothing. Throws the same four typed errors; a
 * 200 for another key or window, or without a non-negative integer, is UNAVAILABLE.
 */
export async function readGatewayAppKeyRunDebit(
  keyId: number,
  bound: GatewayAppKeyRunBound,
): Promise<GatewayAppKeyRunDebit> {
  const now = new Date();
  const end = bound.to === null ? now : bound.to;
  const problem = runDebitProblem(keyId, bound.from, end, now);
  if (problem !== null) throw new GatewayAppKeyInvalidInputError(problem);
  const { url, secret } = appKeyTarget();
  const from = Math.ceil(bound.from.getTime() / 1000);
  const to = Math.floor(end.getTime() / 1000);
  if (to <= from) return { keyId, debitedQuota: 0 };
  const res = await gatewayFetch(
    `${url}/api/motir/app-keys/${encodeURIComponent(String(keyId))}/debit?from=${from}&to=${to}`,
    { method: 'GET', headers: { Authorization: `Bearer ${secret}` } },
  );
  if (!res.ok) throw await refusal(res);
  const debitedQuota = debitOf(await jsonBody(res), { keyId, from, to });
  if (debitedQuota === null) {
    throw new GatewayAppKeyUnavailableError(
      'the gateway answered no debit for this key and window',
    );
  }
  return { keyId, debitedQuota };
}
