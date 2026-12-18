// Node-only SELF-SERVE API boundary mock for E2E (Story MOTIR-12472 · MOTIR-12945).
//
// The API keys page reaches two hosts the acceptance lane never resolves: motir-ai
// (`MOTIR_AI_URL`) for the balance, the usage, the public price list, a purchase's
// Checkout and the purchases list, and motir-gateway (`MOTIR_GATEWAY_URL`) for the
// self-serve key API. This seam stands in for both, the way `test-billing-mock` stands
// in for motir-ai's Stripe routes: an undici intercept installed from the one
// `E2E_MOCK_SEAMS` table behind `E2E_TEST_SELFSERVE_API=1`, dormant everywhere else.
//
// What it answers (shapes read out of motir-ai's `docs/contract.md` and the gateway's
// `controller/motir_selfserve_key.go`):
//   motir-ai origin
//   - GET  /v1/selfserve/balance            → {coreOrganizationId, apiBalanceMicroUsd}
//   - GET  /v1/selfserve/usage              → UTC-bucketed spend per key and model
//   - GET  /v1/public/selfserve/prices      → {version: 1, currency: 'USD', models}
//   - POST /v1/api-balance/checkout-session → {url: E2E_SELFSERVE_CHECKOUT_URL}
//   - GET  /v1/api-balance/purchases        → newest first, opaque cursor
//   gateway origin, behind the lane's own bearer secret
//   - POST   /api/motir/selfserve-keys                      → mint
//   - GET    /api/motir/selfserve-keys?coreOrganizationId=  → list
//   - DELETE /api/motir/selfserve-keys/:keyId               → revoke one
//   - DELETE /api/motir/selfserve-keys?coreOrganizationId=  → revoke an org's keys
//
// ALL STATE is one JSON fixture (`MOTIR_SELFSERVE_API_FIXTURE_PATH`), re-read on EVERY
// request and written through `lib/test-fixture-file`, so a spec rewrites it mid-test
// and the next request answers the change. Per-route `*Unavailable` switches fail ONLY
// their own route for that org (500), so the balance read, the usage read and the key
// list can each be failed on demand while the others keep answering. A JSONL journal
// (`MOTIR_SELFSERVE_API_JOURNAL_PATH`) records each request's method, path with its
// query string and body — never the Authorization header, so the lane's secret never
// reaches a file, and never a minted secret either.
//
// ⚠️ THE MINT SECRET'S NAME IS READ FROM THE KEY CLIENT'S EXPORTED CONSTANT. The
// single-reader boundary scan over lib/, app/, components/ and packages/ finds that
// variable in `lib/gateway/selfServeKeyClient.ts` alone; this module must not spell it.

import { randomBytes } from 'node:crypto';
import {
  appendFixtureFileSync,
  readFixtureFileSync,
  writeFixtureFileSync,
} from '@/lib/test-fixture-file';
import { MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR } from '@/lib/gateway/selfServeKeyClient';
import { selfServePurchaseFee } from '@/lib/selfServeApi/fee';
import type { MockAgent } from 'undici';

/** The synthetic hosted Checkout URL a purchase answers; the spec's `page.route`
 *  fulfils the browser navigation to it — nothing leaves localhost. */
export const E2E_SELFSERVE_CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_e2e_selfserve';

/** One micro-dollar is 1e-6 USD, so one cent is 10,000 of them. */
export const MICRO_USD_PER_CENT = 10_000;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_WINDOW_DAYS = { day: 366, hour: 31 } as const;
const MIN_SECRET_LENGTH = 32;
const KEYS_PATH = '/api/motir/selfserve-keys';
const KEY_NAME_MAX = 30;

export interface SelfServePurchaseRow {
  id: string;
  amountCents: number;
  feeCents: number;
  totalCents: number;
  status: 'open' | 'paid' | 'expired';
  createdAt: string;
  paidAt: string | null;
  /** Recorded on a purchase the seam made, so a repeated request replays it. */
  idempotencyKey?: string;
}

export interface SelfServeUsageEventRow {
  at: string;
  selfServeKeyId: string;
  model: string;
  costMicroUsd: number;
  tokens: number;
  calls: number;
}

/** A key as the gateway stores it; timestamps are unix SECONDS, `expiresAt` ≤ 0 is never. */
export interface SelfServeKeyRow {
  keyId: number;
  name: string;
  prefix: string;
  status: 'active' | 'revoked';
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number;
  quotaUsd: number | null;
  models: string[] | null;
}

export interface SelfServeOrgFixture {
  apiBalanceMicroUsd: number;
  purchases: SelfServePurchaseRow[];
  usageEvents: SelfServeUsageEventRow[];
  keys: SelfServeKeyRow[];
  /** The most live keys the org may hold; absent ⇒ no cap. */
  keyCap?: number;
  balanceUnavailable?: boolean;
  usageUnavailable?: boolean;
  purchasesUnavailable?: boolean;
  keysUnavailable?: boolean;
  orgRevokeFails?: boolean;
  orgClosing?: boolean;
}

export interface SelfServeApiFixture {
  /** The public price list's models, answered verbatim. */
  models?: unknown[];
  pricesUnavailable?: boolean;
  orgs: Record<string, Partial<SelfServeOrgFixture>>;
}

/** One request this seam answered — the journal's line shape (JSONL). */
export interface SelfServeApiJournalEntry {
  method: string;
  path: string;
  body: unknown;
}

// ── Files ───────────────────────────────────────────────────────────────────

export function readSelfServeFixture(): SelfServeApiFixture {
  const path = process.env['MOTIR_SELFSERVE_API_FIXTURE_PATH'];
  if (!path) return { orgs: {} };
  try {
    const parsed = JSON.parse(readFixtureFileSync(path)) as Partial<SelfServeApiFixture>;
    return { ...parsed, orgs: parsed.orgs ?? {} };
  } catch {
    // Absent or half-written ⇒ nothing declared.
    return { orgs: {} };
  }
}

function writeSelfServeFixture(fixture: SelfServeApiFixture): void {
  const path = process.env['MOTIR_SELFSERVE_API_FIXTURE_PATH'];
  if (path) writeFixtureFileSync(path, JSON.stringify(fixture));
}

function orgOf(fixture: SelfServeApiFixture, orgId: string): SelfServeOrgFixture {
  const e = fixture.orgs[orgId] ?? {};
  return {
    apiBalanceMicroUsd: 0,
    purchases: [],
    usageEvents: [],
    keys: [],
    ...e,
  };
}

function saveOrg(fixture: SelfServeApiFixture, orgId: string, org: SelfServeOrgFixture): void {
  fixture.orgs[orgId] = org;
  writeSelfServeFixture(fixture);
}

function journal(method: string, path: string, body: unknown): void {
  const file = process.env['MOTIR_SELFSERVE_API_JOURNAL_PATH'];
  if (!file) return;
  try {
    appendFixtureFileSync(
      file,
      `${JSON.stringify({ method, path, body } satisfies SelfServeApiJournalEntry)}\n`,
    );
  } catch {
    /* the journal is evidence, not behaviour — never fail a request over it */
  }
}

// ── Replies ─────────────────────────────────────────────────────────────────

interface MockReply {
  statusCode: number;
  data: object;
  responseOptions: { headers: Record<string, string> };
}
interface MockRequest {
  path: string;
  method: string;
  body?: unknown;
  headers?: unknown;
}

const json = (statusCode: number, data: object): MockReply => ({
  statusCode,
  data,
  responseOptions: { headers: { 'content-type': 'application/json' } },
});

const problem = (statusCode: number, code: string, title: string, detail: string): MockReply => ({
  statusCode,
  data: { type: 'about:blank', code, title, status: statusCode, detail },
  responseOptions: { headers: { 'content-type': 'application/problem+json' } },
});

const validationError = (detail: string) =>
  problem(400, 'validation_error', 'Validation error', detail);
const internalError = (detail: string) =>
  problem(500, 'internal_error', 'Internal error', `${detail} (E2E fixture)`);

const gatewayError = (statusCode: number, code: string, message: string): MockReply =>
  json(statusCode, { error: { code, message } });

function parseBody(body: unknown): Record<string, unknown> | null {
  if (typeof body !== 'string' || body.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function headerOf(headers: unknown, name: string): string | null {
  if (!headers) return null;
  // undici hands a mock either a record or a flat [name, value, …] list.
  const pairs = Array.isArray(headers)
    ? headers.reduce<string[][]>(
        (acc, _h, i) =>
          i % 2 === 0 ? [...acc, [String(headers[i]), String(headers[i + 1])]] : acc,
        [],
      )
    : Object.entries(headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
  const hit = pairs.find(([k]) => k!.toLowerCase() === name);
  return hit ? hit[1]! : null;
}

function splitPath(reqPath: string): { pathname: string; query: URLSearchParams } {
  const at = reqPath.indexOf('?');
  return {
    pathname: at === -1 ? reqPath : reqPath.slice(0, at),
    query: new URLSearchParams(at === -1 ? '' : reqPath.slice(at + 1)),
  };
}

// ── motir-ai: usage ─────────────────────────────────────────────────────────

/** An ISO-8601 instant that names its zone — the only form motir-ai accepts. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function parseInstant(value: string | null): number | null {
  if (!value || !ISO_WITH_ZONE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

interface Figures {
  costMicroUsd: number;
  tokens: number;
  calls: number;
}
const zero = (): Figures => ({ costMicroUsd: 0, tokens: 0, calls: 0 });
function add(into: Figures, e: Figures): void {
  into.costMicroUsd += e.costMicroUsd;
  into.tokens += e.tokens;
  into.calls += e.calls;
}

function usageAnswer(org: SelfServeOrgFixture, orgId: string, query: URLSearchParams): MockReply {
  const from = parseInstant(query.get('from'));
  const to = parseInstant(query.get('to'));
  const bucket = query.get('bucket');
  if (from === null) return validationError('from must be an ISO-8601 instant with a zone');
  if (to === null) return validationError('to must be an ISO-8601 instant with a zone');
  if (bucket !== 'day' && bucket !== 'hour') return validationError('bucket must be day or hour');
  if (from >= to) return validationError('from must be before to');
  if (to - from > MAX_WINDOW_DAYS[bucket] * DAY_MS) {
    return validationError(`a ${bucket} window can span at most ${MAX_WINDOW_DAYS[bucket]} days`);
  }
  const unit = bucket === 'day' ? DAY_MS : HOUR_MS;
  const totals = zero();
  // bucket start → key id → model → figures
  const grid = new Map<number, Map<string, Map<string, Figures>>>();
  for (const e of org.usageEvents) {
    const at = Date.parse(e.at);
    if (Number.isNaN(at) || at < from || at >= to) continue;
    add(totals, e);
    const start = Math.floor(at / unit) * unit;
    const keys = grid.get(start) ?? new Map<string, Map<string, Figures>>();
    const models = keys.get(e.selfServeKeyId) ?? new Map<string, Figures>();
    const figures = models.get(e.model) ?? zero();
    add(figures, e);
    models.set(e.model, figures);
    keys.set(e.selfServeKeyId, models);
    grid.set(start, keys);
  }
  const buckets = [...grid.entries()]
    .sort(([a], [b]) => a - b)
    .map(([start, keys]) => {
      const bucketTotals = zero();
      const keyRows = [...keys.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([selfServeKeyId, models]) => {
          const keyTotals = zero();
          const modelRows = [...models.entries()]
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([model, f]) => {
              add(keyTotals, f);
              return { model, ...f };
            });
          add(bucketTotals, keyTotals);
          return { selfServeKeyId, ...keyTotals, models: modelRows };
        });
      return { start: new Date(start).toISOString(), ...bucketTotals, keys: keyRows };
    });
  return json(200, {
    coreOrganizationId: orgId,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    bucket,
    buckets,
    totals,
  });
}

// ── motir-ai: purchases ─────────────────────────────────────────────────────

const PAGE_DEFAULT = 25;
const PAGE_MAX = 100;

function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id })).toString('base64url');
}

/** The row id a cursor names, or `null` when it does not decode to `{id}`. */
function decodeCursor(cursor: string): string | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const id = (parsed as { id?: unknown } | null)?.id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function purchasesAnswer(org: SelfServeOrgFixture, query: URLSearchParams): MockReply {
  const rawLimit = query.get('limit');
  let limit = PAGE_DEFAULT;
  if (rawLimit !== null) {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) {
      return validationError(`limit must be a whole number from 1 to ${PAGE_MAX}`);
    }
  }
  // Newest first; the row id breaks a tie so the order is total.
  const rows = [...org.purchases].sort((a, b) =>
    a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
  );
  let start = 0;
  const cursor = query.get('cursor');
  if (cursor !== null) {
    const id = decodeCursor(cursor);
    const index = id === null ? -1 : rows.findIndex((r) => r.id === id);
    if (index === -1) return validationError('cursor is not one this read issued');
    start = index + 1;
  }
  const page = rows.slice(start, start + limit);
  const last = page[page.length - 1];
  const more = start + limit < rows.length;
  return json(200, {
    purchases: page.map(({ idempotencyKey: _key, ...row }) => row),
    nextCursor: more && last ? encodeCursor(last.id) : null,
  });
}

// ── motir-ai: checkout ──────────────────────────────────────────────────────

function checkoutAnswer(
  fixture: SelfServeApiFixture,
  body: Record<string, unknown> | null,
): MockReply {
  const orgId = typeof body?.['coreOrganizationId'] === 'string' ? body['coreOrganizationId'] : '';
  if (!orgId.trim()) return validationError('coreOrganizationId is required');
  for (const field of ['successUrl', 'cancelUrl'] as const) {
    const v = body?.[field];
    if (typeof v !== 'string' || !v.trim()) return validationError(`${field} is required`);
  }
  const amount = body?.['amountCents'];
  const fee = selfServePurchaseFee(typeof amount === 'number' ? amount : Number.NaN);
  if (!fee.ok) {
    return validationError(
      fee.reason === 'below_minimum'
        ? 'below_minimum: the amount must be a whole number of at least 500 cents'
        : 'above_maximum: the amount plus its fee passes 99999999 cents',
    );
  }
  const org = orgOf(fixture, orgId);
  if (org.orgClosing) {
    return problem(409, 'conflict', 'Conflict', 'org_closing: the organization is closing');
  }
  const key = typeof body?.['idempotencyKey'] === 'string' ? body['idempotencyKey'] : undefined;
  const replay = key !== undefined && org.purchases.some((p) => p.idempotencyKey === key);
  if (!replay) {
    org.purchases = [
      ...org.purchases,
      {
        id: `pur_e2e_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        amountCents: fee.amountCents,
        feeCents: fee.feeCents,
        totalCents: fee.totalCents,
        status: 'open',
        createdAt: new Date().toISOString(),
        paidAt: null,
        ...(key !== undefined ? { idempotencyKey: key } : {}),
      },
    ];
    saveOrg(fixture, orgId, org);
  }
  return json(200, { url: E2E_SELFSERVE_CHECKOUT_URL });
}

// ── gateway: keys ───────────────────────────────────────────────────────────

/** The status the gateway derives at read time. */
function statusOf(key: SelfServeKeyRow, nowMs: number): 'active' | 'revoked' | 'expired' {
  if (key.status === 'revoked') return 'revoked';
  return key.expiresAt > 0 && key.expiresAt * 1000 < nowMs ? 'expired' : 'active';
}

function keyWire(key: SelfServeKeyRow, nowMs: number) {
  return {
    keyId: key.keyId,
    name: key.name,
    prefix: key.prefix,
    status: statusOf(key, nowMs),
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt,
    expiresAt: key.expiresAt > 0 ? key.expiresAt : -1,
    quotaUsd: key.quotaUsd,
    models: key.models,
  };
}

/** The bearer gate: 503 when the lane's secret is unset or short, 401 when it is wrong. */
function gatewayGate(req: MockRequest): MockReply | null {
  const secret = process.env[MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR] ?? '';
  if (secret.length < MIN_SECRET_LENGTH) {
    return gatewayError(
      503,
      'selfserve_keys_not_configured',
      'self-serve keys are not configured on this gateway',
    );
  }
  if (headerOf(req.headers, 'authorization') !== `Bearer ${secret}`) {
    return gatewayError(401, 'selfserve_key_unauthorized', 'the bearer secret is not accepted');
  }
  return null;
}

function nextKeyId(fixture: SelfServeApiFixture): number {
  let max = 0;
  for (const org of Object.values(fixture.orgs)) {
    for (const k of org.keys ?? []) max = Math.max(max, k.keyId);
  }
  return max + 1;
}

function randomSecret(): string {
  // A CSPRNG even though this is a test seam: the value has the shape of a
  // real secret, and a scanner cannot tell the two apart.
  return `sk-${randomBytes(20).toString('hex')}`;
}

function mintAnswer(fixture: SelfServeApiFixture, body: Record<string, unknown> | null): MockReply {
  const orgId = typeof body?.['coreOrganizationId'] === 'string' ? body['coreOrganizationId'] : '';
  const name = typeof body?.['name'] === 'string' ? body['name'].trim() : '';
  if (!orgId.trim()) {
    return gatewayError(400, 'selfserve_key_invalid', 'coreOrganizationId is required');
  }
  if (name === '' || name.length > KEY_NAME_MAX) {
    return gatewayError(
      400,
      'selfserve_key_invalid',
      `name must be 1 to ${KEY_NAME_MAX} characters`,
    );
  }
  const org = orgOf(fixture, orgId);
  const nowMs = Date.now();
  const live = org.keys.filter((k) => statusOf(k, nowMs) === 'active').length;
  if (org.keyCap !== undefined && live >= org.keyCap) {
    return gatewayError(
      409,
      'selfserve_key_cap_reached',
      `an organization can hold at most ${org.keyCap} live self-serve keys`,
    );
  }
  const secret = randomSecret();
  const expiresAt = typeof body?.['expiresAt'] === 'number' ? body['expiresAt'] : 0;
  const quotaUsd = typeof body?.['quotaUsd'] === 'number' ? body['quotaUsd'] : null;
  const models = Array.isArray(body?.['models']) ? (body['models'] as string[]) : null;
  const row: SelfServeKeyRow = {
    keyId: nextKeyId(fixture),
    name,
    prefix: secret.slice(0, 8),
    status: 'active',
    createdAt: Math.floor(nowMs / 1000),
    lastUsedAt: null,
    expiresAt: expiresAt > 0 ? expiresAt : 0,
    quotaUsd,
    models,
  };
  org.keys = [...org.keys, row];
  saveOrg(fixture, orgId, org);
  return json(201, {
    key: secret,
    keyId: row.keyId,
    prefix: row.prefix,
    coreOrganizationId: orgId,
    name,
    expiresAt: row.expiresAt > 0 ? row.expiresAt : -1,
    quotaUsd,
    models,
    lane: 'selfserve',
  });
}

function listAnswer(fixture: SelfServeApiFixture, orgId: string): MockReply {
  if (!orgId.trim()) {
    return gatewayError(400, 'selfserve_key_invalid', 'coreOrganizationId is required');
  }
  const org = orgOf(fixture, orgId);
  if (org.keysUnavailable) {
    return gatewayError(500, 'selfserve_keys_not_listed', 'the key list could not be read');
  }
  const nowMs = Date.now();
  return json(200, {
    coreOrganizationId: orgId,
    keys: [...org.keys].sort((a, b) => b.keyId - a.keyId).map((k) => keyWire(k, nowMs)),
  });
}

function revokeOneAnswer(fixture: SelfServeApiFixture, keyId: number): MockReply {
  for (const [orgId, partial] of Object.entries(fixture.orgs)) {
    const org = orgOf(fixture, orgId);
    const row = org.keys.find((k) => k.keyId === keyId);
    if (!row) continue;
    if (row.status === 'revoked') return json(200, { keyId, revoked: 0 });
    row.status = 'revoked';
    saveOrg(fixture, orgId, { ...partial, ...org });
    return json(200, { keyId, revoked: 1 });
  }
  return json(200, { keyId, revoked: 0 });
}

function revokeOrgAnswer(fixture: SelfServeApiFixture, orgId: string): MockReply {
  if (!orgId.trim()) {
    return gatewayError(400, 'selfserve_key_invalid', 'coreOrganizationId is required');
  }
  const org = orgOf(fixture, orgId);
  if (org.orgRevokeFails) {
    return gatewayError(503, 'selfserve_keys_not_revoked', "the org's keys could not be revoked");
  }
  let revoked = 0;
  for (const k of org.keys) {
    if (k.status !== 'revoked') {
      k.status = 'revoked';
      revoked += 1;
    }
  }
  if (revoked > 0) saveOrg(fixture, orgId, org);
  return json(200, { coreOrganizationId: orgId, revoked });
}

// ── Installation ────────────────────────────────────────────────────────────

export function installSelfServeApiBoundaryMock(agent: MockAgent): void {
  const aiOrigin = (process.env['MOTIR_AI_URL'] ?? '').replace(/\/+$/, '');
  if (aiOrigin) {
    const pool = agent.get(aiOrigin);
    const aiRoute = (
      method: 'GET' | 'POST',
      pathname: string,
      answer: (req: MockRequest, query: URLSearchParams) => MockReply,
    ) =>
      pool
        .intercept({ path: (p) => splitPath(p).pathname === pathname, method })
        .reply((req: MockRequest): MockReply => {
          const { query } = splitPath(req.path);
          journal(method, req.path, parseBody(req.body));
          return answer(req, query);
        })
        .persist();

    aiRoute('GET', '/v1/selfserve/balance', (_req, query) => {
      const orgId = query.get('coreOrganizationId') ?? '';
      if (!orgId.trim()) return validationError('coreOrganizationId is required');
      const org = orgOf(readSelfServeFixture(), orgId);
      if (org.balanceUnavailable) return internalError('the balance could not be read');
      return json(200, { coreOrganizationId: orgId, apiBalanceMicroUsd: org.apiBalanceMicroUsd });
    });

    aiRoute('GET', '/v1/selfserve/usage', (_req, query) => {
      const orgId = query.get('coreOrganizationId') ?? '';
      if (!orgId.trim()) return validationError('coreOrganizationId is required');
      const org = orgOf(readSelfServeFixture(), orgId);
      if (org.usageUnavailable) return internalError('the usage could not be read');
      return usageAnswer(org, orgId, query);
    });

    aiRoute('GET', '/v1/public/selfserve/prices', () => {
      const fixture = readSelfServeFixture();
      if (fixture.pricesUnavailable) return internalError('the price list could not be read');
      return json(200, { version: 1, currency: 'USD', models: fixture.models ?? [] });
    });

    aiRoute('POST', '/v1/api-balance/checkout-session', (req) =>
      checkoutAnswer(readSelfServeFixture(), parseBody(req.body)),
    );

    aiRoute('GET', '/v1/api-balance/purchases', (_req, query) => {
      const orgId = query.get('coreOrganizationId') ?? '';
      if (!orgId.trim()) return validationError('coreOrganizationId is required');
      const org = orgOf(readSelfServeFixture(), orgId);
      if (org.purchasesUnavailable) return internalError('the purchases could not be read');
      return purchasesAnswer(org, query);
    });
  }

  const gatewayUrl = process.env['MOTIR_GATEWAY_URL'];
  if (gatewayUrl) {
    const pool = agent.get(new URL(gatewayUrl).origin);
    const isKeys = (p: string) => splitPath(p).pathname === KEYS_PATH;
    const isOneKey = (p: string) => splitPath(p).pathname.startsWith(`${KEYS_PATH}/`);
    const gated = (
      method: 'GET' | 'POST' | 'DELETE',
      match: (p: string) => boolean,
      answer: (req: MockRequest, query: URLSearchParams, fixture: SelfServeApiFixture) => MockReply,
    ) =>
      pool
        .intercept({ path: match, method })
        .reply((req: MockRequest): MockReply => {
          journal(method, req.path, parseBody(req.body));
          const refused = gatewayGate(req);
          if (refused) return refused;
          return answer(req, splitPath(req.path).query, readSelfServeFixture());
        })
        .persist();

    gated('POST', isKeys, (req, _q, fixture) => mintAnswer(fixture, parseBody(req.body)));
    gated('GET', isKeys, (_req, query, fixture) =>
      listAnswer(fixture, query.get('coreOrganizationId') ?? ''),
    );
    gated('DELETE', isKeys, (_req, query, fixture) =>
      revokeOrgAnswer(fixture, query.get('coreOrganizationId') ?? ''),
    );
    gated('DELETE', isOneKey, (req, _q, fixture) => {
      const id = Number(
        decodeURIComponent(splitPath(req.path).pathname.slice(KEYS_PATH.length + 1)),
      );
      if (!Number.isSafeInteger(id) || id <= 0) {
        return gatewayError(400, 'selfserve_key_invalid', 'keyId must be a positive integer');
      }
      return revokeOneAnswer(fixture, id);
    });
  }
}

/**
 * Mark an org's purchase paid and credit its API balance, exactly once: the
 * balance rises by `amountCents × 10,000` micro-dollars (the fee is Motir's, not
 * balance). A second call finds the purchase already paid and changes nothing.
 * Answers whether THIS call was the one that paid it.
 */
export function markFixturePurchasePaid(
  orgId: string,
  purchaseId: string,
  now = new Date(),
): boolean {
  const fixture = readSelfServeFixture();
  const org = orgOf(fixture, orgId);
  const purchase = org.purchases.find((p) => p.id === purchaseId);
  if (!purchase) throw new Error(`org ${orgId} has no purchase ${purchaseId} in the fixture`);
  if (purchase.status === 'paid') return false;
  purchase.status = 'paid';
  purchase.paidAt = now.toISOString();
  org.apiBalanceMicroUsd += purchase.amountCents * MICRO_USD_PER_CENT;
  saveOrg(fixture, orgId, org);
  return true;
}
