import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import {
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import { gatewayResourceUrl } from '@/lib/oauth/config';
import { createTestWorkspace } from '../fixtures/workspaceFixtures';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  OTHER_CLIENT_ID,
  configureGateway,
  gatewayRequest,
  seedOAuthClients,
  setGatewayEnv,
  storeGatewayToken,
} from '../helpers/gatewayTokens';

// THE INTEGRATION GATE OF THE GATEWAY KEY AND USAGE ROUTES (Story MOTIR-12635 ·
// Subtask MOTIR-13048): the four real handlers under app/api/gateway/orgs/[orgId]
// run against the real database, the real access check and the real self-serve
// service. Only `fetch` is replaced, by a recording stand-in for motir-ai and the
// gateway's key API, so both clients run for real and the wire is what is asserted.
vi.mock('@/lib/billing/seatSync', () => ({ enqueueScaledTrackerSeatSync: vi.fn() }));

const { GET: listKeys, POST: mintKey } = await import('@/app/api/gateway/orgs/[orgId]/keys/route');
const { DELETE: revokeKey } = await import('@/app/api/gateway/orgs/[orgId]/keys/[keyId]/route');
const { GET: getUsage } = await import('@/app/api/gateway/orgs/[orgId]/usage/route');

const AI = 'https://ai.test';
const GW = 'https://gateway.test';
const MINT_SECRET = 'mint-secret-selfserve-0123456789abcdef';
const SECRET = 'sk-MINTED-SECRET-VALUE-0123456789';
const saved = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

// ── The recording stand-in ──────────────────────────────────────────────────

interface Seen {
  method: string;
  url: URL;
  auth: string | null;
  body: Record<string, unknown> | null;
}
let seen: Seen[] = [];
let gatewayKeys: Array<Record<string, unknown>> = [];
let gatewayMode: 'up' | 'down' | 'html' | 'cap' = 'up';
let aiMode: 'up' | 'down' = 'up';
let usageAnswer: (req: Seen) => unknown = () => emptyUsage();

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const wire = () => seen.filter((r) => r.url.origin === AI || r.url.origin === GW);
const gwWrites = () => seen.filter((r) => r.url.origin === GW && r.method !== 'GET');
const aiUsage = () => seen.filter((r) => r.url.pathname === '/v1/selfserve/usage');
const emptyUsage = () => ({
  coreOrganizationId: 'o',
  from: 'f',
  to: 't',
  bucket: 'day',
  buckets: [],
  totals: { costMicroUsd: 0, tokens: 0, calls: 0 },
});
const usageWith = (
  keys: unknown[],
  totals: { costMicroUsd: number; tokens: number; calls: number },
) => ({
  ...emptyUsage(),
  buckets: [{ start: '2026-12-18T00:00:00.000Z', ...totals, keys }],
  totals,
});
const gwKey = (over: Record<string, unknown> = {}) => ({
  keyId: 7,
  name: 'laptop',
  prefix: 'sk-abc',
  status: 'active',
  createdAt: Math.floor((Date.now() - 10 * 86_400_000) / 1000),
  lastUsedAt: null,
  expiresAt: -1,
  quotaUsd: 2,
  models: ['gpt-x'],
  ...over,
});

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const raw = typeof init?.body === 'string' ? init.body : null;
      const req: Seen = {
        method: init?.method ?? 'GET',
        url,
        auth: new Headers(init?.headers).get('authorization'),
        body: raw === null ? null : (JSON.parse(raw) as Record<string, unknown>),
      };
      seen.push(req);
      if (url.origin === AI) {
        if (aiMode === 'down') return json(503, { code: 'unavailable', title: 'u', status: 503 });
        if (url.pathname === '/v1/selfserve/usage') return json(200, usageAnswer(req));
      }
      if (url.origin === GW) {
        if (gatewayMode === 'down') throw new TypeError('fetch failed');
        if (gatewayMode === 'html')
          return new Response('<html>bad gateway</html>', { status: 502 });
        if (req.method === 'POST') {
          if (gatewayMode === 'cap') {
            return json(409, {
              error: { code: 'selfserve_key_cap_reached', message: 'at most 20 keys per org' },
            });
          }
          return json(201, {
            key: SECRET,
            keyId: 9,
            prefix: 'sk-MIN',
            coreOrganizationId: req.body?.['coreOrganizationId'],
            name: req.body?.['name'],
            expiresAt: req.body?.['expiresAt'] ? req.body['expiresAt'] : -1,
            quotaUsd: req.body?.['quotaUsd'],
            models: req.body?.['models'],
            lane: 'selfserve',
          });
        }
        if (req.method === 'GET') return json(200, { coreOrganizationId: 'o', keys: gatewayKeys });
        if (req.method === 'DELETE') return json(200, { keyId: 7, revoked: 1 });
      }
      throw new Error(`unrouted ${req.method} ${url.toString()}`);
    }),
  );
}

beforeEach(async () => {
  await truncateAuthTables();
  seen = [];
  gatewayKeys = [];
  gatewayMode = 'up';
  aiMode = 'up';
  usageAnswer = () => emptyUsage();
  configureGateway();
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'ai-service-token');
  vi.stubEnv('MOTIR_GATEWAY_URL', GW);
  vi.stubEnv('MOTIR_SELFSERVE_KEY_MINT_SECRET', MINT_SECRET);
  stubFetch();
  await seedOAuthClients();
});
afterEach(() => {
  setGatewayEnv(saved.secret, saved.origin);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function setup(role: 'owner' | 'admin' | 'member' = 'owner') {
  const { workspace, owner } = await createTestWorkspace();
  const orgId = workspace.organizationId;
  let userId = owner.id;
  if (role !== 'owner') {
    const user = await createTestUser();
    await adminDb.organizationMembership.create({
      data: { organizationId: orgId, userId: user.id, role },
    });
    userId = user.id;
  }
  return { orgId, userId, bearer: await storeGatewayToken(userId) };
}

const ctx = (orgId: string, keyId?: string) => ({
  params: Promise.resolve(keyId === undefined ? { orgId } : { orgId, keyId }),
});
const base = (orgId: string) => `http://localhost:3000/api/gateway/orgs/${orgId}`;
const WIN = 'from=2026-12-01T00:00:00.000Z&to=2026-12-08T00:00:00.000Z&bucket=day';
const body = async (res: Response) => (await res.json()) as Record<string, unknown>;
const expectNoStore = (res: Response) => expect(res.headers.get('cache-control')).toBe('no-store');
const post = (orgId: string, bearer: string | undefined, payload: unknown) =>
  mintKey(
    gatewayRequest(`${base(orgId)}/keys`, bearer, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    ctx(orgId),
  );

type Call = (orgId: string, bearer?: string) => Promise<Response>;
const ROUTES: Array<[string, Call]> = [
  ['GET keys', (o, b) => listKeys(gatewayRequest(`${base(o)}/keys`, b), ctx(o))],
  ['POST keys', (o, b) => post(o, b, { name: 'laptop' })],
  [
    'DELETE keys/:id',
    (o, b) => revokeKey(gatewayRequest(`${base(o)}/keys/7`, b, { method: 'DELETE' }), ctx(o, '7')),
  ],
  ['GET usage', (o, b) => getUsage(gatewayRequest(`${base(o)}/usage?${WIN}`, b), ctx(o))],
];

describe('the access check, on all four routes, against real rows', () => {
  it.each(ROUTES)('%s: 401 for every unusable bearer, nothing on the wire', async (_n, call) => {
    const { orgId, userId } = await setup();
    const bearers: Array<string | undefined> = [
      undefined,
      'garbage',
      await storeGatewayToken(userId, { expiresAt: new Date(Date.now() - 1000) }),
      await storeGatewayToken(userId, { revoked: new Date() }),
      await storeGatewayToken(userId, { clientId: OTHER_CLIENT_ID }),
      await storeGatewayToken(userId, { resources: [`${gatewayResourceUrl()}/other`] }),
    ];
    for (const bearer of bearers) {
      const res = await call(orgId, bearer);
      expect(res.status).toBe(401);
      expect(await body(res)).toEqual({ code: 'unauthorized' });
      expectNoStore(res);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
    }
    expect(wire()).toEqual([]);
  });

  it.each(ROUTES)(
    '%s: not_a_member, org_suspended, billing_required — never on the wire',
    async (_n, call) => {
      const a = await setup('owner');
      const stranger = await setup('owner');
      const plain = await setup('member');
      const gone = await call('no-such-org', a.bearer);
      expect(await body(gone)).toEqual({ code: 'not_a_member' });
      const outsider = await call(a.orgId, stranger.bearer);
      expect(outsider.status).toBe(403);
      expect(await body(outsider)).toEqual({ code: 'not_a_member' });
      expectNoStore(outsider);
      const member = await call(plain.orgId, plain.bearer);
      expect(await body(member)).toEqual({ code: 'billing_required' });
      await adminDb.organization.update({
        where: { id: plain.orgId },
        data: { suspendedAt: new Date() },
      });
      const suspendedMember = await call(plain.orgId, plain.bearer);
      expect(await body(suspendedMember)).toEqual({ code: 'org_suspended' });
      await adminDb.organization.update({
        where: { id: a.orgId },
        data: { suspendedAt: new Date() },
      });
      const suspended = await call(a.orgId, a.bearer);
      expect(await body(suspended)).toEqual({ code: 'org_suspended' });
      expectNoStore(suspended);
      expect(wire()).toEqual([]);
    },
  );

  it('lets an owner and an admin through to their service answer', async () => {
    const admin = await setup('admin');
    const res = await listKeys(
      gatewayRequest(`${base(admin.orgId)}/keys`, admin.bearer),
      ctx(admin.orgId),
    );
    expect(res.status).toBe(200);
  });

  it('puts the account before membership before org suspension before billing', async () => {
    const a = await setup('owner');
    const outsider = await createTestUser();
    const outsiderBearer = await storeGatewayToken(outsider.id);
    await adminDb.user.update({ where: { id: outsider.id }, data: { suspendedAt: new Date() } });
    const first = await listKeys(
      gatewayRequest(`${base(a.orgId)}/keys`, outsiderBearer),
      ctx(a.orgId),
    );
    expect(await body(first)).toEqual({ code: 'account_suspended' });
    await adminDb.organization.update({
      where: { id: a.orgId },
      data: { suspendedAt: new Date() },
    });
    const second = await listKeys(gatewayRequest(`${base(a.orgId)}/keys`, a.bearer), ctx(a.orgId));
    expect(await body(second)).toEqual({ code: 'org_suspended' });
    expect(wire()).toEqual([]);
  });

  it('reads the check fresh on every call with one token', async () => {
    const { orgId, userId, bearer } = await setup('admin');
    const ask = async () => (await body(await ROUTES[0]![1](orgId, bearer))).code;
    expect(await ask()).toBeUndefined();
    await adminDb.organizationMembership.update({
      where: { organizationId_userId: { organizationId: orgId, userId } },
      data: { role: 'member' },
    });
    expect(await ask()).toBe('billing_required');
    await adminDb.organizationMembership.delete({
      where: { organizationId_userId: { organizationId: orgId, userId } },
    });
    expect(await ask()).toBe('not_a_member');
    await adminDb.user.update({ where: { id: userId }, data: { suspendedAt: new Date() } });
    expect(await ask()).toBe('account_suspended');
  });
});

describe('POST keys', () => {
  it('mints with a name alone and sends the gateway the org, no limits and no project', async () => {
    const { orgId, bearer } = await setup();
    const res = await post(orgId, bearer, { name: 'laptop' });
    expect(res.status).toBeGreaterThanOrEqual(200);
    expect(res.status).toBeLessThan(300);
    expectNoStore(res);
    expect(await body(res)).toMatchObject({ secret: SECRET, keyId: 9, name: 'laptop' });
    const [mint] = gwWrites();
    expect(mint!.auth).toBe(`Bearer ${MINT_SECRET}`);
    expect(mint!.body).toEqual({
      coreOrganizationId: orgId,
      name: 'laptop',
      expiresAt: 0,
      quotaUsd: null,
      models: null,
    });
  });

  it('sends the expiry in unix seconds, the quota in dollars and the models unchanged', async () => {
    const { orgId, bearer } = await setup();
    const expiresAt = new Date(Date.now() + 30 * 86_400_000);
    const res = await post(orgId, bearer, {
      name: 'ci',
      expiresAt: expiresAt.toISOString(),
      quotaMicroUsd: 2_000_000,
      models: ['gpt-x', 'gpt-y'],
    });
    expect(await body(res)).toMatchObject({ quotaMicroUsd: 2_000_000, models: ['gpt-x', 'gpt-y'] });
    expect(gwWrites()[0]!.body).toMatchObject({
      expiresAt: Math.floor(expiresAt.getTime() / 1000),
      quotaUsd: 2,
      models: ['gpt-x', 'gpt-y'],
    });
  });

  it('binds the key to the path org whatever the body names, with no project field', async () => {
    const { orgId, bearer } = await setup();
    const other = await setup();
    await post(orgId, bearer, {
      name: 'laptop',
      coreOrganizationId: other.orgId,
      organizationId: other.orgId,
      projectId: 'p1',
    });
    const sent = gwWrites()[0]!.body!;
    expect(sent['coreOrganizationId']).toBe(orgId);
    expect(Object.keys(sent).filter((k) => /project/i.test(k))).toEqual([]);
  });

  it.each([
    ['a missing name', {}, 'name'],
    ['a blank name', { name: '   ' }, 'name'],
    ['a 31-character name', { name: 'x'.repeat(31) }, 'name'],
    ['a past expiry', { name: 'a', expiresAt: '2020-01-01T00:00:00.000Z' }, 'expiresAt'],
    ['a zero quota', { name: 'a', quotaMicroUsd: 0 }, 'quotaUsd'],
    ['a negative quota', { name: 'a', quotaMicroUsd: -5 }, 'quotaUsd'],
    ['a blank model', { name: 'a', models: ['  '] }, 'models'],
    ['a model with a comma', { name: 'a', models: ['a,b'] }, 'models'],
  ])(
    'refuses %s as invalid_key_request naming %s, nothing on the wire',
    async (_n, payload, field) => {
      const { orgId, bearer } = await setup();
      const res = await post(orgId, bearer, payload);
      expect(res.status).toBe(400);
      expectNoStore(res);
      expect(await body(res)).toEqual({ code: 'invalid_key_request', field });
      expect(wire()).toEqual([]);
    },
  );

  it('answers the cap refusal with the gateway’s own message, no secret', async () => {
    const { orgId, bearer } = await setup();
    gatewayMode = 'cap';
    const res = await post(orgId, bearer, { name: 'laptop' });
    expect(res.status).toBe(409);
    expectNoStore(res);
    const answer = await body(res);
    expect(answer).toMatchObject({
      code: 'selfserve_key_cap_reached',
      reason: { message: 'at most 20 keys per org' },
    });
    expect(JSON.stringify(answer)).not.toContain('sk-');
  });
});

describe('GET keys', () => {
  it('answers each key with both figures as separate numbers and no secret', async () => {
    const { orgId, bearer } = await setup();
    gatewayKeys = [
      gwKey(),
      gwKey({ keyId: 8, name: 'old', status: 'revoked' }),
      gwKey({ keyId: 9, name: 'lapsed', status: 'expired', quotaUsd: null, models: null }),
    ];
    usageAnswer = () =>
      usageWith([{ selfServeKeyId: '7', costMicroUsd: 500_000, tokens: 5, calls: 1, models: [] }], {
        costMicroUsd: 500_000,
        tokens: 5,
        calls: 1,
      });
    const res = await listKeys(gatewayRequest(`${base(orgId)}/keys`, bearer), ctx(orgId));
    expect(res.status).toBe(200);
    expectNoStore(res);
    const answer = await body(res);
    expect(answer.spendUnavailable).toBe(false);
    const keys = answer.keys as Array<Record<string, unknown>>;
    expect(keys.map((k) => k.status)).toEqual(['active', 'revoked', 'expired']);
    expect(keys[0]).toMatchObject({
      keyId: 7,
      name: 'laptop',
      prefix: 'sk-abc',
      quotaMicroUsd: 2_000_000,
      quotaUsedMicroUsd: 500_000,
      spendLast30DaysMicroUsd: 500_000,
      models: ['gpt-x'],
    });
    expect(JSON.stringify(answer)).not.toMatch(/"(secret|key)":/);
  });

  it('tiles a lifetime read over a key older than 366 days and keeps the 30-day figure apart', async () => {
    const { orgId, bearer } = await setup();
    const created = Math.floor((Date.now() - 500 * 86_400_000) / 1000);
    gatewayKeys = [gwKey({ createdAt: created })];
    usageAnswer = (req) => {
      const span =
        (Date.parse(req.url.searchParams.get('to')!) -
          Date.parse(req.url.searchParams.get('from')!)) /
        86_400_000;
      const cost = span > 31 ? 1_000_000 : 250_000;
      return usageWith(
        [{ selfServeKeyId: '7', costMicroUsd: cost, tokens: 1, calls: 1, models: [] }],
        { costMicroUsd: cost, tokens: 1, calls: 1 },
      );
    };
    const res = await listKeys(gatewayRequest(`${base(orgId)}/keys`, bearer), ctx(orgId));
    const reads = aiUsage();
    for (const r of reads) expect(r.url.searchParams.get('bucket')).toBe('day');
    const spans = reads.map(
      (r) =>
        (Date.parse(r.url.searchParams.get('to')!) - Date.parse(r.url.searchParams.get('from')!)) /
        86_400_000,
    );
    expect(Math.max(...spans)).toBeLessThanOrEqual(366);
    expect(reads.length).toBeGreaterThanOrEqual(3);
    const [key] = (await body(res)).keys as Array<Record<string, unknown>>;
    expect(key!.spendLast30DaysMicroUsd).toBe(250_000);
    expect(key!.quotaUsedMicroUsd).toBe(1_000_000 * (reads.length - 1));
  });

  it('answers an empty list with no spend read', async () => {
    const { orgId, bearer } = await setup();
    const res = await listKeys(gatewayRequest(`${base(orgId)}/keys`, bearer), ctx(orgId));
    expect(await body(res)).toEqual({ keys: [], spendUnavailable: false });
    expect(aiUsage()).toEqual([]);
  });

  it('lists every key with null spend, never zero, when only the spend read fails', async () => {
    const { orgId, bearer } = await setup();
    gatewayKeys = [gwKey()];
    aiMode = 'down';
    const res = await listKeys(gatewayRequest(`${base(orgId)}/keys`, bearer), ctx(orgId));
    expect(res.status).toBe(200);
    const answer = await body(res);
    expect(answer.spendUnavailable).toBe(true);
    expect((answer.keys as Array<Record<string, unknown>>)[0]).toMatchObject({
      quotaUsedMicroUsd: null,
      spendLast30DaysMicroUsd: null,
    });
  });
});

describe('the gateway key API is down', () => {
  it.each(['down', 'html'] as const)(
    'answers 503 api_keys_unavailable on all three key routes (%s)',
    async (mode) => {
      const { orgId, bearer } = await setup();
      gatewayMode = mode;
      for (const [, call] of ROUTES.slice(0, 3)) {
        const res = await call(orgId, bearer);
        expect(res.status).toBe(503);
        expectNoStore(res);
        expect(await body(res)).toEqual({ code: 'api_keys_unavailable' });
      }
    },
  );

  it('answers 503 and sends nothing when the mint secret is unset', async () => {
    const { orgId, bearer } = await setup();
    vi.stubEnv('MOTIR_SELFSERVE_KEY_MINT_SECRET', '');
    for (const [, call] of ROUTES.slice(0, 3)) {
      const res = await call(orgId, bearer);
      expect(res.status).toBe(503);
      expect(await body(res)).toEqual({ code: 'api_keys_unavailable' });
    }
    expect(wire()).toEqual([]);
  });
});

describe('DELETE keys/:keyId', () => {
  const del = (orgId: string, bearer: string, id: string) =>
    revokeKey(
      gatewayRequest(`${base(orgId)}/keys/${id}`, bearer, { method: 'DELETE' }),
      ctx(orgId, id),
    );

  it('revokes an active key of the org with one DELETE carrying the mint secret', async () => {
    const { orgId, bearer } = await setup();
    gatewayKeys = [gwKey()];
    const res = await del(orgId, bearer, '7');
    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(await body(res)).toEqual({ keyId: 7, revoked: true });
    const [sent] = gwWrites();
    expect(sent!.method).toBe('DELETE');
    expect(sent!.url.pathname).toBe('/api/motir/selfserve-keys/7');
    expect(sent!.auth).toBe(`Bearer ${MINT_SECRET}`);
  });

  it('answers 404 key_not_found for a key the org does not hold, sending no DELETE', async () => {
    const { orgId, bearer } = await setup();
    gatewayKeys = [gwKey({ keyId: 1 })];
    const res = await del(orgId, bearer, '7');
    expect(res.status).toBe(404);
    expectNoStore(res);
    expect(await body(res)).toEqual({ code: 'key_not_found' });
    expect(gwWrites()).toEqual([]);
  });

  it('is a no-op success for a key already revoked', async () => {
    const { orgId, bearer } = await setup();
    gatewayKeys = [gwKey({ status: 'revoked' })];
    const res = await del(orgId, bearer, '7');
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ keyId: 7, revoked: false });
    expect(gwWrites()).toEqual([]);
  });
});

describe('GET usage', () => {
  const get = (orgId: string, bearer: string, query = WIN) =>
    getUsage(gatewayRequest(`${base(orgId)}/usage?${query}`, bearer), ctx(orgId));

  it('answers motir-ai’s totals with per-key and per-model rows, an unlisted id as revoked', async () => {
    const { orgId, bearer } = await setup();
    gatewayKeys = [gwKey()];
    usageAnswer = () =>
      usageWith(
        [
          {
            selfServeKeyId: '7',
            costMicroUsd: 3_000_000,
            tokens: 30,
            calls: 3,
            models: [{ model: 'm-a', costMicroUsd: 3_000_000, tokens: 30, calls: 3 }],
          },
          {
            selfServeKeyId: '99',
            costMicroUsd: 1_000_000,
            tokens: 10,
            calls: 1,
            models: [{ model: 'm-b', costMicroUsd: 1_000_000, tokens: 10, calls: 1 }],
          },
        ],
        { costMicroUsd: 4_000_000, tokens: 40, calls: 4 },
      );
    const res = await get(orgId, bearer);
    expect(res.status).toBe(200);
    expectNoStore(res);
    const answer = await body(res);
    expect(answer.totals).toEqual({ costMicroUsd: 4_000_000, tokens: 40, calls: 4 });
    const keys = answer.keys as Array<Record<string, unknown>>;
    expect(keys.find((k) => k.selfServeKeyId === '99')).toMatchObject({
      name: null,
      prefix: null,
      status: 'revoked',
    });
    expect((answer.models as unknown[]).length).toBe(2);
    const [read] = aiUsage();
    expect(read!.url.searchParams.get('coreOrganizationId')).toBe(orgId);
    expect(read!.url.searchParams.get('from')).toBe('2026-12-01T00:00:00.000Z');
    expect(read!.url.searchParams.get('to')).toBe('2026-12-08T00:00:00.000Z');
    expect(read!.url.searchParams.get('bucket')).toBe('day');
  });

  it('answers an empty window as zero totals and empty rows', async () => {
    const { orgId, bearer } = await setup();
    const answer = await body(await get(orgId, bearer));
    expect(answer).toMatchObject({
      totals: { costMicroUsd: 0, tokens: 0, calls: 0 },
      keys: [],
      models: [],
    });
  });

  it.each([
    [
      'a day window over 366 days',
      'from=2025-01-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z&bucket=day',
    ],
    [
      'an hour window over 31 days',
      'from=2026-10-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z&bucket=hour',
    ],
    ['a reversed window', 'from=2026-12-08T00:00:00.000Z&to=2026-12-01T00:00:00.000Z&bucket=day'],
    ['a missing from', 'to=2026-12-08T00:00:00.000Z&bucket=day'],
    ['a blank to', 'from=2026-12-01T00:00:00.000Z&to=&bucket=day'],
    ['a non-date from', 'from=soon&to=2026-12-08T00:00:00.000Z&bucket=day'],
    ['a missing bucket', 'from=2026-12-01T00:00:00.000Z&to=2026-12-08T00:00:00.000Z'],
    ['a blank bucket', 'from=2026-12-01T00:00:00.000Z&to=2026-12-08T00:00:00.000Z&bucket='],
  ])('answers 400 invalid_window for %s and asks motir-ai nothing', async (_n, query) => {
    const { orgId, bearer } = await setup();
    const res = await get(orgId, bearer, query);
    expect(res.status).toBe(400);
    expectNoStore(res);
    expect(await body(res)).toEqual({ code: 'invalid_window' });
    expect(aiUsage()).toEqual([]);
  });

  it('answers 503 api_usage_unavailable when motir-ai fails or is not configured', async () => {
    const { orgId, bearer } = await setup();
    aiMode = 'down';
    const failed = await get(orgId, bearer);
    expect(failed.status).toBe(503);
    expectNoStore(failed);
    expect(await body(failed)).toEqual({ code: 'api_usage_unavailable' });
    aiMode = 'up';
    vi.stubEnv('MOTIR_AI_URL', '');
    const unconfigured = await get(orgId, bearer);
    expect(await body(unconfigured)).toEqual({ code: 'api_usage_unavailable' });
  });
});

describe('the minted secret never reaches motir-core’s own output', () => {
  it('appears in no console or logger line across a mint, a refused mint and a list', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
    const { orgId, bearer } = await setup();
    await post(orgId, bearer, { name: 'laptop' });
    gatewayMode = 'cap';
    await post(orgId, bearer, { name: 'again' });
    gatewayMode = 'up';
    gatewayKeys = [gwKey()];
    const list = await listKeys(gatewayRequest(`${base(orgId)}/keys`, bearer), ctx(orgId));
    expect(JSON.stringify(await body(list))).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(SECRET);
  });
});
