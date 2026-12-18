import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR } from '@/lib/gateway/selfServeKeyClient';

// THE SELF-SERVE API SEAM (MOTIR-12945): the fixture-backed mock for motir-ai's
// balance, usage, price, Checkout and purchases routes and the gateway's self-serve key
// API, driven with plain fetch (not the motir-core clients, so it depends on no sibling
// code beyond the key client's exported env-var constant).

const AI = 'http://motir-ai.selfserve-seam.test';
const GW = 'http://motir-gateway.selfserve-seam.test';
const SECRET = 'selfserve-seam-test-secret-of-at-least-32-chars';
const ORG = 'org_a';
const OTHER = 'org_b';

let dir: string;
let fixturePath: string;
let journalPath: string;
let agent: MockAgent;

const {
  E2E_SELFSERVE_CHECKOUT_URL,
  headerOf,
  installSelfServeApiBoundaryMock,
  markFixturePurchasePaid,
} = await import('@/lib/test-selfserve-api-mock');
const helper = await import('./e2e/_helpers/selfserve-api-seam');

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'motir-selfserve-seam-'));
  fixturePath = join(dir, 'fixture.json');
  journalPath = join(dir, 'journal.jsonl');
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_GATEWAY_URL', GW);
  vi.stubEnv(MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR, SECRET);
  vi.stubEnv('MOTIR_SELFSERVE_API_FIXTURE_PATH', fixturePath);
  vi.stubEnv('MOTIR_SELFSERVE_API_JOURNAL_PATH', journalPath);
  agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  installSelfServeApiBoundaryMock(agent);
});

beforeEach(() => {
  vi.stubEnv(MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR, SECRET);
  helper.writeSelfServeApiFixture({ orgs: {} });
  helper.resetSelfServeApiJournal();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await agent.close();
});

const get = (path: string) => fetch(`${AI}${path}`);
const post = (path: string, body: unknown) =>
  fetch(`${AI}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const gw = (method: string, path: string, body?: unknown, bearer: string | null = SECRET) =>
  fetch(`${GW}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const KEYS = '/api/motir/selfserve-keys';

const q = (o: Record<string, string>) => `?${new URLSearchParams(o).toString()}`;
const fig = (c: number) => ({ costMicroUsd: c, tokens: c * 10, calls: 1 });

describe('balance', () => {
  it('echoes the org and its fixture value; an unnamed org is zero; blank is refused', async () => {
    helper.patchSelfServeApiOrg(ORG, { apiBalanceMicroUsd: 10_000_000 });
    const named = await get(`/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`);
    expect(named.status).toBe(200);
    expect(await named.json()).toEqual({ coreOrganizationId: ORG, apiBalanceMicroUsd: 10_000_000 });
    const none = await get(`/v1/selfserve/balance${q({ coreOrganizationId: OTHER })}`);
    expect(await none.json()).toEqual({ coreOrganizationId: OTHER, apiBalanceMicroUsd: 0 });
    const blank = await get(`/v1/selfserve/balance${q({ coreOrganizationId: '' })}`);
    expect(blank.status).toBe(400);
    expect(blank.headers.get('content-type')).toContain('application/problem+json');
    expect((await blank.json()).code).toBe('validation_error');
  });

  it('balanceUnavailable is a 500 internal_error, never a zero', async () => {
    helper.patchSelfServeApiOrg(ORG, { apiBalanceMicroUsd: 5, balanceUnavailable: true });
    const res = await get(`/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`);
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe('internal_error');
  });
});

describe('usage', () => {
  const events = [
    { at: '2026-12-01T10:30:00Z', selfServeKeyId: '7', model: 'b', ...fig(5) },
    { at: '2026-12-01T10:45:00Z', selfServeKeyId: '7', model: 'a', ...fig(3) },
    { at: '2026-12-02T23:59:59Z', selfServeKeyId: '8', model: 'a', ...fig(2) },
    { at: '2026-12-03T00:00:00Z', selfServeKeyId: '7', model: 'a', ...fig(99) },
  ];
  const window = (extra: Record<string, string> = {}) =>
    q({
      coreOrganizationId: ORG,
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-03T00:00:00Z',
      bucket: 'day',
      ...extra,
    });

  it('counts only in-window events into sparse ascending UTC buckets with equal sums', async () => {
    helper.patchSelfServeApiOrg(ORG, { usageEvents: events });
    const res = await get(`/v1/selfserve/usage${window()}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ coreOrganizationId: ORG, bucket: 'day' });
    expect(body.totals).toEqual({ costMicroUsd: 10, tokens: 100, calls: 3 });
    expect(body.buckets.map((b: { start: string }) => b.start)).toEqual([
      '2026-12-01T00:00:00.000Z',
      '2026-12-02T00:00:00.000Z',
    ]);
    const first = body.buckets[0];
    expect(first.costMicroUsd).toBe(8);
    expect(first.keys).toEqual([
      {
        selfServeKeyId: '7',
        ...{ costMicroUsd: 8, tokens: 80, calls: 2 },
        models: [
          { model: 'a', ...fig(3) },
          { model: 'b', ...fig(5) },
        ],
      },
    ]);
    expect(body.buckets[1].keys[0].selfServeKeyId).toBe('8');
  });

  it('groups on the UTC hour for the hour bucket', async () => {
    helper.patchSelfServeApiOrg(ORG, { usageEvents: events });
    const body = await (await get(`/v1/selfserve/usage${window({ bucket: 'hour' })}`)).json();
    expect(body.buckets.map((b: { start: string }) => b.start)).toEqual([
      '2026-12-01T10:00:00.000Z',
      '2026-12-02T23:00:00.000Z',
    ]);
  });

  it.each([
    ['a day window over 366 days', { from: '2025-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }],
    ['an hour window over 31 days', { bucket: 'hour', to: '2027-02-01T00:00:00Z' }],
    ['a zone-less from', { from: '2026-12-01T00:00:00' }],
    ['a zone-less to', { to: '2026-12-03T00:00:00' }],
    ['from at to', { from: '2026-12-03T00:00:00Z' }],
    ['an unknown bucket', { bucket: 'week' }],
  ])('refuses %s with validation_error and no figures', async (_n, extra) => {
    helper.patchSelfServeApiOrg(ORG, { usageEvents: events });
    const res = await get(`/v1/selfserve/usage${window(extra as Record<string, string>)}`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('validation_error');
    expect(body.totals).toBeUndefined();
  });

  it('a blank org is refused; usageUnavailable is 500; an unnamed org is empty', async () => {
    expect((await get(`/v1/selfserve/usage${window({ coreOrganizationId: '' })}`)).status).toBe(
      400,
    );
    helper.patchSelfServeApiOrg(ORG, { usageEvents: events, usageUnavailable: true });
    const res = await get(`/v1/selfserve/usage${window()}`);
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe('internal_error');
    const empty = await (
      await get(`/v1/selfserve/usage${window({ coreOrganizationId: OTHER })}`)
    ).json();
    expect(empty).toMatchObject({ buckets: [], totals: { costMicroUsd: 0, tokens: 0, calls: 0 } });
  });
});

describe('prices', () => {
  it('answers the fixture models verbatim, and 500 when switched off', async () => {
    const models = [{ model: 'm1', unit: 'token' }];
    helper.writeSelfServeApiFixture({ models, orgs: {} });
    const res = await get('/v1/public/selfserve/prices');
    expect(await res.json()).toEqual({ version: 1, currency: 'USD', models });
    helper.writeSelfServeApiFixture({ models, pricesUnavailable: true, orgs: {} });
    const off = await get('/v1/public/selfserve/prices');
    expect(off.status).toBe(500);
    expect((await off.json()).models).toBeUndefined();
  });

  it('answers an empty list when the fixture names none', async () => {
    expect(await (await get('/v1/public/selfserve/prices')).json()).toMatchObject({ models: [] });
  });
});

describe('checkout-session', () => {
  const req = (over: Record<string, unknown> = {}) => ({
    coreOrganizationId: ORG,
    amountCents: 1000,
    successUrl: 'https://app/s',
    cancelUrl: 'https://app/c',
    idempotencyKey: 'k1',
    ...over,
  });

  it('records one open purchase and replays a repeated idempotency key', async () => {
    helper.patchSelfServeApiOrg(ORG, { apiBalanceMicroUsd: 7 });
    for (let i = 0; i < 2; i += 1) {
      const res = await post('/v1/api-balance/checkout-session', req());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ url: E2E_SELFSERVE_CHECKOUT_URL });
    }
    const org = helper.readSelfServeApiFixture().orgs[ORG]!;
    expect(org.purchases).toHaveLength(1);
    expect(org.purchases![0]).toMatchObject({
      status: 'open',
      amountCents: 1000,
      feeCents: 80,
      totalCents: 1080,
      paidAt: null,
    });
    expect(org.apiBalanceMicroUsd).toBe(7);
    const journal = helper.readSelfServeApiJournal();
    expect(journal).toHaveLength(2);
    expect(journal[0]).toMatchObject({
      method: 'POST',
      path: '/v1/api-balance/checkout-session',
      body: { amountCents: 1000, idempotencyKey: 'k1' },
    });
  });

  it('a different key buys again; the fee follows motir-ai’s rule', async () => {
    await post(
      '/v1/api-balance/checkout-session',
      req({ amountCents: 10000, idempotencyKey: 'a' }),
    );
    await post(
      '/v1/api-balance/checkout-session',
      req({ amountCents: 1500, idempotencyKey: undefined }),
    );
    const rows = helper.readSelfServeApiFixture().orgs[ORG]!.purchases!;
    expect(rows.map((r) => [r.amountCents, r.feeCents, r.totalCents])).toEqual([
      [10000, 550, 10550],
      [1500, 83, 1583],
    ]);
  });

  it.each([
    ['499 cents', { amountCents: 499 }, 400, 'below_minimum:'],
    ['a fractional amount', { amountCents: 500.5 }, 400, 'below_minimum:'],
    ['a total over the ceiling', { amountCents: 99_999_999 }, 400, 'above_maximum:'],
  ])('refuses %s and records nothing', async (_n, over, status, prefix) => {
    const res = await post('/v1/api-balance/checkout-session', req(over));
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail.startsWith(prefix)).toBe(true);
    expect(helper.readSelfServeApiFixture().orgs[ORG]?.purchases ?? []).toHaveLength(0);
  });

  it('refuses a closing org with 409 and a blank org, success or cancel with 400', async () => {
    helper.patchSelfServeApiOrg(ORG, { orgClosing: true });
    const closing = await post('/v1/api-balance/checkout-session', req());
    expect(closing.status).toBe(409);
    const body = await closing.json();
    expect(body.code).toBe('conflict');
    expect(body.detail.startsWith('org_closing')).toBe(true);
    expect(helper.readSelfServeApiFixture().orgs[ORG]?.purchases ?? []).toHaveLength(0);
    for (const over of [{ coreOrganizationId: '' }, { successUrl: '' }, { cancelUrl: ' ' }]) {
      expect((await post('/v1/api-balance/checkout-session', req(over))).status).toBe(400);
    }
    const noBody = await fetch(`${AI}/v1/api-balance/checkout-session`, { method: 'POST' });
    expect(noBody.status).toBe(400);
  });
});

describe('markSelfServePurchasePaid', () => {
  it('pays once: status, paidAt and amountCents × 10,000 micro-dollars', async () => {
    await post('/v1/api-balance/checkout-session', {
      coreOrganizationId: ORG,
      amountCents: 2000,
      successUrl: 's',
      cancelUrl: 'c',
    });
    const id = helper.readSelfServeApiFixture().orgs[ORG]!.purchases![0]!.id;
    helper.markSelfServePurchasePaid(ORG, id);
    helper.markSelfServePurchasePaid(ORG, id);
    const org = helper.readSelfServeApiFixture().orgs[ORG]!;
    expect(org.purchases![0]).toMatchObject({ status: 'paid' });
    expect(org.purchases![0]!.paidAt).not.toBeNull();
    expect(org.apiBalanceMicroUsd).toBe(20_000_000);
    expect(() => helper.markSelfServePurchasePaid(ORG, 'nope')).toThrow(/no purchase/);
  });

  it('the in-process twin pays once and reports whether it did', async () => {
    helper.patchSelfServeApiOrg(ORG, {
      purchases: [
        {
          id: 'p1',
          amountCents: 500,
          feeCents: 80,
          totalCents: 580,
          status: 'open',
          createdAt: '2026-12-01T00:00:00Z',
          paidAt: null,
        },
      ],
    });
    expect(markFixturePurchasePaid(ORG, 'p1')).toBe(true);
    expect(markFixturePurchasePaid(ORG, 'p1')).toBe(false);
    expect(helper.readSelfServeApiFixture().orgs[ORG]!.apiBalanceMicroUsd).toBe(5_000_000);
    expect(() => markFixturePurchasePaid(ORG, 'zz')).toThrow(/no purchase/);
  });
});

describe('purchases', () => {
  const row = (id: string, createdAt: string, status: 'open' | 'paid' | 'expired' = 'paid') => ({
    id,
    amountCents: 500,
    feeCents: 80,
    totalCents: 580,
    status,
    createdAt,
    paidAt: status === 'paid' ? createdAt : null,
  });
  const seed = () =>
    helper.patchSelfServeApiOrg(ORG, {
      purchases: [
        row('p1', '2026-12-01T00:00:00Z'),
        row('p3', '2026-12-03T00:00:00Z', 'open'),
        row('p2', '2026-12-02T00:00:00Z', 'expired'),
      ],
    });
  const page = (extra: Record<string, string> = {}) =>
    get(`/v1/api-balance/purchases${q({ coreOrganizationId: ORG, ...extra })}`);

  it('pages newest first with an opaque cursor naming the last row', async () => {
    seed();
    const all = await (await page()).json();
    expect(all.purchases.map((p: { id: string }) => p.id)).toEqual(['p3', 'p2', 'p1']);
    expect(all.nextCursor).toBeNull();
    expect(all.purchases[0]).toMatchObject({ status: 'open', paidAt: null });
    const two = await (await page({ limit: '2' })).json();
    expect(two.purchases.map((p: { id: string }) => p.id)).toEqual(['p3', 'p2']);
    expect(two.nextCursor).toBe(Buffer.from(JSON.stringify({ id: 'p2' })).toString('base64url'));
    const rest = await (await page({ cursor: two.nextCursor })).json();
    expect(rest.purchases.map((p: { id: string }) => p.id)).toEqual(['p1']);
    expect(rest.nextCursor).toBeNull();
  });

  it('answers an empty page, refuses bad paging, and fails on its own switch', async () => {
    expect(await (await page()).json()).toEqual({ purchases: [], nextCursor: null });
    seed();
    for (const bad of <Record<string, string>[]>[
      { limit: '0' },
      { limit: '101' },
      { limit: 'x' },
      { cursor: 'not-a-cursor' },
    ]) {
      expect((await page(bad)).status).toBe(400);
    }
    const unknown = Buffer.from(JSON.stringify({ id: 'zz' })).toString('base64url');
    expect((await page({ cursor: unknown })).status).toBe(400);
    expect((await get(`/v1/api-balance/purchases${q({ coreOrganizationId: '' })}`)).status).toBe(
      400,
    );
    helper.patchSelfServeApiOrg(ORG, { purchasesUnavailable: true });
    const down = await page();
    expect(down.status).toBe(500);
    expect((await down.json()).code).toBe('internal_error');
    // Only its own route fails.
    expect((await get(`/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`)).status).toBe(200);
  });

  it('a purchase row never carries the idempotency key', async () => {
    await post('/v1/api-balance/checkout-session', {
      coreOrganizationId: ORG,
      amountCents: 500,
      successUrl: 's',
      cancelUrl: 'c',
      idempotencyKey: 'secret-ish',
    });
    const body = await (await page()).json();
    expect(JSON.stringify(body)).not.toContain('secret-ish');
  });
});

describe('gateway keys', () => {
  it('mints with the bearer, lists without a secret, and maps never/null on the wire', async () => {
    const res = await gw('POST', KEYS, {
      coreOrganizationId: ORG,
      name: 'ci',
      expiresAt: 0,
      quotaUsd: null,
      models: null,
    });
    expect(res.status).toBe(201);
    const minted = await res.json();
    expect(minted.key.startsWith('sk-')).toBe(true);
    expect(minted).toMatchObject({
      keyId: 1,
      coreOrganizationId: ORG,
      name: 'ci',
      expiresAt: -1,
      quotaUsd: null,
      models: null,
      lane: 'selfserve',
    });
    const list = await gw('GET', `${KEYS}${q({ coreOrganizationId: ORG })}`);
    const text = await list.text();
    expect(text).not.toContain(minted.key);
    const body = JSON.parse(text);
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]).toMatchObject({
      keyId: 1,
      status: 'active',
      expiresAt: -1,
      lastUsedAt: null,
    });
    // The secret is in no fixture and no journal.
    const fixtureText = JSON.stringify(helper.readSelfServeApiFixture());
    expect(fixtureText).not.toContain(minted.key);
    expect(JSON.stringify(helper.readSelfServeApiJournal())).not.toContain(minted.key);
  });

  it('keeps a quota, an expiry and an allow-list, and derives expired at read time', async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const a = await (
      await gw('POST', KEYS, {
        coreOrganizationId: ORG,
        name: 'a',
        expiresAt: future,
        quotaUsd: 2.5,
        models: ['m1'],
      })
    ).json();
    expect(a).toMatchObject({ expiresAt: future, quotaUsd: 2.5, models: ['m1'] });
    helper.patchSelfServeApiOrg(ORG, {
      keys: [
        ...helper.readSelfServeApiFixture().orgs[ORG]!.keys!,
        {
          keyId: 50,
          name: 'old',
          prefix: 'sk-old',
          status: 'active',
          createdAt: 1,
          lastUsedAt: 2,
          expiresAt: 100,
          quotaUsd: null,
          models: null,
        },
      ],
    });
    const body = await (await gw('GET', `${KEYS}${q({ coreOrganizationId: ORG })}`)).json();
    expect(body.keys.map((k: { keyId: number; status: string }) => [k.keyId, k.status])).toEqual([
      [50, 'expired'],
      [a.keyId, 'active'],
    ]);
  });

  it('gates every call: 503 unconfigured or short secret, 401 no or wrong bearer; each journaled', async () => {
    for (const bearer of [null, 'wrong']) {
      const res = await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'x' }, bearer);
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe('selfserve_key_unauthorized');
    }
    vi.stubEnv(MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR, 'short');
    const short = await gw('GET', `${KEYS}${q({ coreOrganizationId: ORG })}`);
    expect(short.status).toBe(503);
    expect((await short.json()).error.code).toBe('selfserve_keys_not_configured');
    vi.stubEnv(MOTIR_SELFSERVE_KEY_MINT_SECRET_ENV_VAR, '');
    expect((await gw('DELETE', `${KEYS}/1`)).status).toBe(503);
    expect(helper.readSelfServeApiFixture().orgs[ORG]?.keys ?? []).toHaveLength(0);
    const journal = helper.readSelfServeApiJournal();
    expect(journal).toHaveLength(4);
    expect(JSON.stringify(journal)).not.toContain('Bearer');
    expect(JSON.stringify(journal)).not.toContain(SECRET);
  });

  it('refuses a mint at the cap and a bad name, and a failing list never answers empty', async () => {
    helper.patchSelfServeApiOrg(ORG, { keyCap: 1 });
    expect((await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'one' })).status).toBe(201);
    const capped = await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'two' });
    expect(capped.status).toBe(409);
    const body = await capped.json();
    expect(body.error.code).toBe('selfserve_key_cap_reached');
    expect(body.error.message).toContain('1');
    expect(body.key).toBeUndefined();
    expect(helper.readSelfServeApiFixture().orgs[ORG]!.keys).toHaveLength(1);
    for (const bad of [
      { name: '' },
      { name: 'x'.repeat(31) },
      { name: 'ok', coreOrganizationId: '' },
    ]) {
      const res = await gw('POST', KEYS, { coreOrganizationId: ORG, ...bad });
      expect(res.status).toBe(400);
    }
    helper.patchSelfServeApiOrg(ORG, { keysUnavailable: true });
    const down = await gw('GET', `${KEYS}${q({ coreOrganizationId: ORG })}`);
    expect(down.status).toBe(500);
    expect((await down.json()).error.code).toBe('selfserve_keys_not_listed');
    expect((await gw('GET', `${KEYS}${q({ coreOrganizationId: '' })}`)).status).toBe(400);
  });

  it('a revoked key frees a slot under the cap', async () => {
    helper.patchSelfServeApiOrg(ORG, { keyCap: 1 });
    const first = await (await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'one' })).json();
    await gw('DELETE', `${KEYS}/${first.keyId}`);
    expect((await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'two' })).status).toBe(201);
  });

  it('revokes one key once, then reports zero; an unknown id and a bad id are harmless', async () => {
    const k = await (await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'one' })).json();
    expect(await (await gw('DELETE', `${KEYS}/${k.keyId}`)).json()).toEqual({
      keyId: k.keyId,
      revoked: 1,
    });
    expect(await (await gw('DELETE', `${KEYS}/${k.keyId}`)).json()).toEqual({
      keyId: k.keyId,
      revoked: 0,
    });
    expect(await (await gw('DELETE', `${KEYS}/999`)).json()).toEqual({ keyId: 999, revoked: 0 });
    expect((await gw('DELETE', `${KEYS}/abc`)).status).toBe(400);
    const listed = await (await gw('GET', `${KEYS}${q({ coreOrganizationId: ORG })}`)).json();
    expect(listed.keys[0].status).toBe('revoked');
  });

  it('revokes an org’s keys, counting only live ones; a failing switch changes nothing', async () => {
    await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'one' });
    const two = await (await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'two' })).json();
    await gw('POST', KEYS, { coreOrganizationId: OTHER, name: 'theirs' });
    await gw('DELETE', `${KEYS}/${two.keyId}`);
    helper.patchSelfServeApiOrg(ORG, { orgRevokeFails: true });
    const failed = await gw('DELETE', `${KEYS}${q({ coreOrganizationId: ORG })}`);
    expect(failed.status).toBe(503);
    expect((await failed.json()).error.code).toBe('selfserve_keys_not_revoked');
    helper.patchSelfServeApiOrg(ORG, { orgRevokeFails: false });
    expect(await (await gw('DELETE', `${KEYS}${q({ coreOrganizationId: ORG })}`)).json()).toEqual({
      coreOrganizationId: ORG,
      revoked: 1,
    });
    expect(await (await gw('DELETE', `${KEYS}${q({ coreOrganizationId: ORG })}`)).json()).toEqual({
      coreOrganizationId: ORG,
      revoked: 0,
    });
    const other = await (await gw('GET', `${KEYS}${q({ coreOrganizationId: OTHER })}`)).json();
    expect(other.keys[0].status).toBe('active');
    expect((await gw('DELETE', `${KEYS}${q({ coreOrganizationId: '' })}`)).status).toBe(400);
  });
});

describe('journal and fixture', () => {
  it('writes one line per request, resets by truncation, and re-reads the fixture each time', async () => {
    helper.patchSelfServeApiOrg(ORG, { apiBalanceMicroUsd: 1 });
    await get(`/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`);
    helper.patchSelfServeApiOrg(ORG, { apiBalanceMicroUsd: 2 });
    const second = await (
      await get(`/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`)
    ).json();
    expect(second.apiBalanceMicroUsd).toBe(2);
    const journal = helper.readSelfServeApiJournal();
    expect(journal.map((j) => [j.method, j.path])).toEqual([
      ['GET', `/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`],
      ['GET', `/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`],
    ]);
    helper.resetSelfServeApiJournal();
    expect(helper.readSelfServeApiJournal()).toEqual([]);
  });

  it('treats an absent or half-written fixture as nothing declared', async () => {
    writeFileSync(fixturePath, '{not json');
    const res = await get(`/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`);
    expect((await res.json()).apiBalanceMicroUsd).toBe(0);
    expect(helper.readSelfServeApiFixture()).toEqual({ orgs: {} });
  });

  it('the helper names the env var when the lane env is unset', () => {
    vi.stubEnv('MOTIR_SELFSERVE_API_FIXTURE_PATH', '');
    expect(() => helper.readSelfServeApiFixture()).toThrow(/MOTIR_SELFSERVE_API_FIXTURE_PATH/);
    vi.stubEnv('MOTIR_SELFSERVE_API_FIXTURE_PATH', fixturePath);
    vi.stubEnv('MOTIR_SELFSERVE_API_JOURNAL_PATH', '');
    expect(() => helper.resetSelfServeApiJournal()).toThrow(/MOTIR_SELFSERVE_API_JOURNAL_PATH/);
    vi.stubEnv('MOTIR_SELFSERVE_API_JOURNAL_PATH', journalPath);
  });

  it('installs nothing when no origin is configured', async () => {
    vi.stubEnv('MOTIR_AI_URL', '');
    vi.stubEnv('MOTIR_GATEWAY_URL', '');
    const a = new MockAgent();
    const spy = vi.spyOn(a, 'get');
    installSelfServeApiBoundaryMock(a);
    expect(spy).not.toHaveBeenCalled();
    vi.stubEnv('MOTIR_AI_URL', AI);
    vi.stubEnv('MOTIR_GATEWAY_URL', GW);
    await a.close();
  });
});

describe('edges', () => {
  it('orders several keys and models inside one bucket, and ignores a malformed event', async () => {
    helper.patchSelfServeApiOrg(ORG, {
      usageEvents: [
        { at: '2026-12-01T10:00:00Z', selfServeKeyId: '9', model: 'z', ...fig(1) },
        { at: '2026-12-01T10:00:00Z', selfServeKeyId: '2', model: 'y', ...fig(1) },
        { at: 'not-a-date', selfServeKeyId: '3', model: 'a', ...fig(50) },
      ],
    });
    const body = await (
      await get(
        `/v1/selfserve/usage${q({
          coreOrganizationId: ORG,
          from: '2026-12-01T00:00:00+00:00',
          to: '2026-12-02T00:00:00Z',
          bucket: 'day',
        })}`,
      )
    ).json();
    expect(body.buckets).toHaveLength(1);
    expect(body.buckets[0].keys.map((k: { selfServeKeyId: string }) => k.selfServeKeyId)).toEqual([
      '2',
      '9',
    ]);
    expect(body.totals.costMicroUsd).toBe(2);
  });

  it('answers 400 for an unparseable body and still journals it', async () => {
    const res = await fetch(`${AI}/v1/api-balance/checkout-session`, {
      method: 'POST',
      body: '[1]',
    });
    expect(res.status).toBe(400);
    const bad = await fetch(`${AI}/v1/api-balance/checkout-session`, {
      method: 'POST',
      body: 'not json',
    });
    expect(bad.status).toBe(400);
    expect(helper.readSelfServeApiJournal().map((j) => j.body)).toEqual([null, null]);
  });

  it('a mint with a non-array allow-list and no expiry stores nulls; revoke finds the owning org', async () => {
    const k = await (
      await gw('POST', KEYS, { coreOrganizationId: OTHER, name: 'o', models: 'x', quotaUsd: 'x' })
    ).json();
    expect(k).toMatchObject({ models: null, quotaUsd: null, expiresAt: -1 });
    await gw('POST', KEYS, { coreOrganizationId: ORG, name: 'mine' });
    expect((await (await gw('DELETE', `${KEYS}/${k.keyId}`)).json()).revoked).toBe(1);
    const mine = await (await gw('GET', `${KEYS}${q({ coreOrganizationId: ORG })}`)).json();
    expect(mine.keys[0].status).toBe('active');
  });

  it('with no fixture or journal path the seam answers empty and records nothing', async () => {
    vi.stubEnv('MOTIR_SELFSERVE_API_FIXTURE_PATH', '');
    vi.stubEnv('MOTIR_SELFSERVE_API_JOURNAL_PATH', '');
    const res = await get(`/v1/selfserve/balance${q({ coreOrganizationId: ORG })}`);
    expect((await res.json()).apiBalanceMicroUsd).toBe(0);
    const bought = await post('/v1/api-balance/checkout-session', {
      coreOrganizationId: ORG,
      amountCents: 500,
      successUrl: 's',
      cancelUrl: 'c',
    });
    expect(bought.status).toBe(200);
    vi.stubEnv('MOTIR_SELFSERVE_API_FIXTURE_PATH', fixturePath);
    vi.stubEnv('MOTIR_SELFSERVE_API_JOURNAL_PATH', journalPath);
    expect(helper.readSelfServeApiJournal()).toEqual([]);
  });

  it('the helper reads an absent journal as empty', () => {
    vi.stubEnv('MOTIR_SELFSERVE_API_JOURNAL_PATH', join(dir, 'missing.jsonl'));
    expect(helper.readSelfServeApiJournal()).toEqual([]);
    vi.stubEnv('MOTIR_SELFSERVE_API_JOURNAL_PATH', journalPath);
  });

  it('refuses markSelfServePurchasePaid for an org the fixture does not name', () => {
    expect(() => helper.markSelfServePurchasePaid('ghost', 'p')).toThrow(/no purchase/);
  });

  it('reads a fixture with no orgs as empty and credits an org with no balance yet', () => {
    writeFileSync(fixturePath, '{}');
    expect(helper.readSelfServeApiFixture()).toEqual({ orgs: {} });
    writeFileSync(
      fixturePath,
      JSON.stringify({
        orgs: {
          [ORG]: {
            purchases: [
              {
                id: 'p',
                amountCents: 500,
                feeCents: 80,
                totalCents: 580,
                status: 'open',
                createdAt: 'x',
                paidAt: null,
              },
            ],
          },
        },
      }),
    );
    helper.markSelfServePurchasePaid(ORG, 'p');
    expect(helper.readSelfServeApiFixture().orgs[ORG]!.apiBalanceMicroUsd).toBe(5_000_000);
  });

  it('reads a header from a record, a flat pair list or nothing', () => {
    expect(headerOf({ Authorization: 'Bearer a' }, 'authorization')).toBe('Bearer a');
    expect(headerOf(['X-A', '1', 'Authorization', 'Bearer b'], 'authorization')).toBe('Bearer b');
    expect(headerOf(['X-A', '1'], 'authorization')).toBeNull();
    expect(headerOf(undefined, 'authorization')).toBeNull();
  });
});
