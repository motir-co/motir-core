import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import {
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import { createTestWorkspace } from '../fixtures/workspaceFixtures';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  GATEWAY_TEST_ORIGIN,
  configureGateway,
  gatewayRequest,
  seedOAuthClients,
  setGatewayEnv,
  storeGatewayToken,
} from '../helpers/gatewayTokens';

// THE INTEGRATION GATE OF THE GATEWAY BALANCE ROUTES (Story MOTIR-12634 · Subtask
// MOTIR-12991). The four real handlers under app/api/gateway/orgs/[orgId] run
// against the real database; only `fetch` is replaced, by a recording stand-in for
// motir-ai, so the access check, the shared self-serve service and motir-ai's client
// all run for real and the wire is what is asserted.

// The settings action resolves its session and org through these two; they are the
// only stubs of the settings-path case.
const session = vi.hoisted(() => ({ userId: '', organizationId: '', role: 'owner' }));
vi.mock('@/lib/auth', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth')>()),
  getSession: async () => (session.userId ? { user: { id: session.userId } } : null),
}));
vi.mock('@/lib/workspaces/tierDisclosure.server', async (orig) => ({
  ...(await orig<typeof import('@/lib/workspaces/tierDisclosure.server')>()),
  resolveActiveOrganizationForPane: async () => ({
    organization: { id: session.organizationId },
    role: session.role,
  }),
}));

const { GET: getBalance } = await import('@/app/api/gateway/orgs/[orgId]/balance/route');
const { GET: listPurchases, POST: startPurchase } =
  await import('@/app/api/gateway/orgs/[orgId]/purchases/route');
const { GET: getQuote } = await import('@/app/api/gateway/orgs/[orgId]/purchases/quote/route');
const { selfServeApiService } = await import('@/lib/services/selfServeApiService');
const { startApiBalancePurchase } =
  await import('@/app/(authed)/settings/organization/api-keys/actions');

const AI = 'https://ai.test';
const AI_TOKEN = 'ai-service-token';
const saved = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

// ── The recording stand-in for motir-ai ─────────────────────────────────────

interface Seen {
  method: string;
  url: URL;
  body: Record<string, unknown> | null;
}
interface Purchase {
  id: string;
  amountCents: number;
  feeCents: number;
  totalCents: number;
  status: string;
  createdAt: string;
  paidAt: string | null;
}
let seen: Seen[] = [];
let balance = 0;
let purchases: Purchase[] = [];
let sessionsByKey = new Map<string, string>();
let nextCursor: string | null = null;
let mode: 'up' | 'fail' | 'refuse' | 'closing' = 'up';

const wire = () => seen.filter((r) => r.url.origin === AI);
const writes = () => wire().filter((r) => r.method !== 'GET');
const checkouts = () => wire().filter((r) => r.url.pathname === '/v1/api-balance/checkout-session');
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const raw = typeof init?.body === 'string' ? init.body : null;
      const req: Seen = {
        method: init?.method ?? 'GET',
        url,
        body: raw === null ? null : (JSON.parse(raw) as Record<string, unknown>),
      };
      seen.push(req);
      if (mode === 'refuse') throw new TypeError('fetch failed');
      if (mode === 'fail') return json(503, { code: 'unavailable', title: 'u', status: 503 });
      if (url.pathname === '/v1/selfserve/balance')
        return json(200, { apiBalanceMicroUsd: balance });
      if (url.pathname === '/v1/api-balance/purchases') {
        return json(200, { purchases, nextCursor });
      }
      if (url.pathname === '/v1/api-balance/checkout-session') {
        if (mode === 'closing') {
          return json(409, {
            code: 'conflict',
            title: 'c',
            status: 409,
            detail: 'org_closing: closing',
          });
        }
        const key = String(req.body?.['idempotencyKey'] ?? `none-${seen.length}`);
        if (!sessionsByKey.has(key)) {
          sessionsByKey.set(key, `https://checkout.test/c/${sessionsByKey.size + 1}`);
          purchases.push({
            id: `p${purchases.length + 1}`,
            amountCents: Number(req.body?.['amountCents']),
            feeCents: 80,
            totalCents: Number(req.body?.['amountCents']) + 80,
            status: 'open',
            createdAt: '2026-12-01T00:00:00.000Z',
            paidAt: null,
          });
        }
        return json(200, { url: sessionsByKey.get(key) });
      }
      throw new Error(`unrouted ${req.method} ${url.toString()}`);
    }),
  );
}

beforeEach(async () => {
  await truncateAuthTables();
  seen = [];
  balance = 0;
  purchases = [];
  sessionsByKey = new Map();
  nextCursor = null;
  mode = 'up';
  session.userId = '';
  configureGateway();
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', AI_TOKEN);
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_BASE_URL', 'https://app.test');
  stubFetch();
  await seedOAuthClients();
});
afterEach(() => {
  setGatewayEnv(saved.secret, saved.origin);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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
  return { orgId, userId, ownerId: owner.id, bearer: await storeGatewayToken(userId) };
}

const ctx = (orgId: string) => ({ params: Promise.resolve({ orgId }) });
const url = (orgId: string, tail: string) =>
  `http://localhost:3000/api/gateway/orgs/${orgId}/${tail}`;
const body = async (res: Response) => (await res.json()) as Record<string, unknown>;
const post = (orgId: string, bearer: string | undefined, payload: unknown, key?: string) =>
  startPurchase(
    gatewayRequest(url(orgId, 'purchases'), bearer, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key !== undefined ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(payload),
    }),
    ctx(orgId),
  );

type Call = (orgId: string, bearer?: string) => Promise<Response>;
const ROUTES: Array<[string, Call]> = [
  ['balance', (o, b) => getBalance(gatewayRequest(url(o, 'balance'), b), ctx(o))],
  ['purchases', (o, b) => listPurchases(gatewayRequest(url(o, 'purchases'), b), ctx(o))],
  [
    'quote',
    (o, b) => getQuote(gatewayRequest(url(o, 'purchases/quote?amountCents=1000'), b), ctx(o)),
  ],
  ['purchase start', (o, b) => post(o, b, { amountCents: 1000 }, 'k')],
];

// ── The access check on all four routes ─────────────────────────────────────

describe.each(ROUTES)('access check — %s', (_name, call) => {
  it('401 for every unusable credential, with WWW-Authenticate', async () => {
    const { orgId, userId } = await setup();
    const expired = await storeGatewayToken(userId, { expiresAt: new Date(Date.now() - 1000) });
    const revoked = await storeGatewayToken(userId, { revoked: new Date() });
    const wrongResource = await storeGatewayToken(userId, { resources: ['https://other.test'] });
    for (const bearer of [undefined, 'garbage', expired, revoked, wrongResource]) {
      const res = await call(orgId, bearer);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await body(res)).toEqual({ code: 'unauthorized' });
    }
    expect(wire()).toHaveLength(0);
  });

  it('403 not_a_member alike for a non-member and an unknown org', async () => {
    const mine = await setup();
    const other = await setup();
    const stranger = await call(other.orgId, mine.bearer);
    const unknown = await call('no-such-org', mine.bearer);
    for (const res of [stranger, unknown]) {
      expect(res.status).toBe(403);
      expect(await body(res)).toEqual({ code: 'not_a_member' });
    }
    expect(wire()).toHaveLength(0);
  });

  it('403 org_suspended, 403 billing_required, and owner and admin pass', async () => {
    const member = await setup('member');
    const refused = await call(member.orgId, member.bearer);
    expect(refused.status).toBe(403);
    expect(await body(refused)).toEqual({ code: 'billing_required' });
    expect(wire()).toHaveLength(0);

    const admin = await setup('admin');
    expect((await call(admin.orgId, admin.bearer)).status).toBe(200);
    const owner = await setup('owner');
    expect((await call(owner.orgId, owner.bearer)).status).toBe(200);

    await adminDb.organization.update({
      where: { id: owner.orgId },
      data: { suspendedAt: new Date() },
    });
    seen = [];
    const suspended = await call(owner.orgId, owner.bearer);
    expect(suspended.status).toBe(403);
    expect(await body(suspended)).toEqual({ code: 'org_suspended' });
    expect(wire()).toHaveLength(0);
  });

  it('a suspended person is account_suspended ahead of membership, and the order holds', async () => {
    const { orgId, userId, bearer } = await setup();
    const other = await setup();
    await adminDb.user.update({ where: { id: userId }, data: { suspendedAt: new Date() } });
    // not a member of `other` AND suspended: the account is named first.
    expect(await body(await call(other.orgId, bearer))).toEqual({ code: 'account_suspended' });
    expect(await body(await call(orgId, bearer))).toEqual({ code: 'account_suspended' });
    // an unusable token is named before the account.
    expect(await body(await call(orgId, 'garbage'))).toEqual({ code: 'unauthorized' });
    await adminDb.user.update({ where: { id: userId }, data: { suspendedAt: null } });
    // membership before org suspension before billing.
    await adminDb.organization.update({
      where: { id: other.orgId },
      data: { suspendedAt: new Date() },
    });
    expect(await body(await call(other.orgId, bearer))).toEqual({ code: 'not_a_member' });
    expect(wire()).toHaveLength(0);
  });

  it('holds on the next call with the same token: role change, removal, suspension', async () => {
    const { orgId, userId, bearer } = await setup('admin');
    expect((await call(orgId, bearer)).status).toBe(200);
    await adminDb.organizationMembership.updateMany({
      where: { organizationId: orgId, userId },
      data: { role: 'member' },
    });
    expect(await body(await call(orgId, bearer))).toEqual({ code: 'billing_required' });
    await adminDb.organizationMembership.deleteMany({ where: { organizationId: orgId, userId } });
    expect(await body(await call(orgId, bearer))).toEqual({ code: 'not_a_member' });
    await adminDb.user.update({ where: { id: userId }, data: { suspendedAt: new Date() } });
    expect(await body(await call(orgId, bearer))).toEqual({ code: 'account_suspended' });
  });

  it('refuses with the { code } shape and no money value in the body', async () => {
    const member = await setup('member');
    const res = await call(member.orgId, member.bearer);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(await body(res))).toEqual(['code']);
  });
});

// ── The four success answers ────────────────────────────────────────────────

describe('success answers', () => {
  it('balance: positive, zero and below zero, exactly the stand-in’s figure', async () => {
    const { orgId, bearer } = await setup('admin');
    for (const micro of [12_345_678, 0, -3_000_000]) {
      balance = micro;
      const res = await getBalance(gatewayRequest(url(orgId, 'balance'), bearer), ctx(orgId));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await body(res)).toEqual({ organizationId: orgId, balanceMicroUsd: micro });
    }
  });

  it('purchases: fields, a cursor forwarded verbatim, null on the last page, an empty page', async () => {
    const { orgId, bearer } = await setup();
    purchases = [
      {
        id: 'p1',
        amountCents: 1000,
        feeCents: 80,
        totalCents: 1080,
        status: 'paid',
        createdAt: '2026-12-01T00:00:00.000Z',
        paidAt: '2026-12-01T00:01:00.000Z',
      },
    ];
    nextCursor = 'c2';
    const res = await listPurchases(
      gatewayRequest(url(orgId, 'purchases?cursor=c%201'), bearer),
      ctx(orgId),
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await body(res)).toEqual({ purchases, nextCursor: 'c2' });
    expect(wire()[0]!.url.searchParams.get('cursor')).toBe('c 1');
    nextCursor = null;
    expect(
      await body(await listPurchases(gatewayRequest(url(orgId, 'purchases'), bearer), ctx(orgId))),
    ).toEqual({ purchases, nextCursor: null });
    purchases = [];
    expect(
      await body(await listPurchases(gatewayRequest(url(orgId, 'purchases'), bearer), ctx(orgId))),
    ).toEqual({ purchases: [], nextCursor: null });
  });

  it('quote: the $0.80 floor and above it', async () => {
    const { orgId, bearer } = await setup();
    for (const [amount, fee, total] of [
      [1000, 80, 1080],
      [10000, 550, 10550],
    ]) {
      const res = await getQuote(
        gatewayRequest(url(orgId, `purchases/quote?amountCents=${amount}`), bearer),
        ctx(orgId),
      );
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await body(res)).toEqual({ amountCents: amount, feeCents: fee, totalCents: total });
    }
    expect(wire()).toHaveLength(0);
  });

  it('purchase start: checkoutUrl, never cached', async () => {
    const { orgId, bearer } = await setup();
    const res = await post(orgId, bearer, { amountCents: 1500 }, 'k1');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await body(res)).toEqual({ checkoutUrl: 'https://checkout.test/c/1' });
  });
});

// ── Refusals ────────────────────────────────────────────────────────────────

describe('refusals', () => {
  it('quote: below_minimum with minimumCents, invalid_input, above_maximum', async () => {
    const { orgId, bearer } = await setup();
    const ask = async (q: string) => {
      const res = await getQuote(
        gatewayRequest(url(orgId, `purchases/quote${q}`), bearer),
        ctx(orgId),
      );
      return { status: res.status, body: await body(res) };
    };
    for (const q of ['?amountCents=499', '?amountCents=0', '?amountCents=1000.5']) {
      expect(await ask(q)).toEqual({
        status: 400,
        body: { code: 'below_minimum', minimumCents: 500 },
      });
    }
    for (const q of ['', '?amountCents=', '?amountCents=abc']) {
      expect(await ask(q)).toEqual({ status: 400, body: { code: 'invalid_input' } });
    }
    expect(await ask('?amountCents=99999999')).toEqual({
      status: 400,
      body: { code: 'above_maximum' },
    });
  });

  it('purchase start: each refusal, no checkoutUrl, no checkout request for a bad amount', async () => {
    const { orgId, bearer } = await setup();
    const below = await post(orgId, bearer, { amountCents: 499 }, 'k');
    expect(below.status).toBe(400);
    expect(await body(below)).toEqual({ code: 'below_minimum', minimumCents: 500 });
    const above = await post(orgId, bearer, { amountCents: 99_999_999 }, 'k');
    expect(await body(above)).toEqual({ code: 'above_maximum' });
    for (const [payload, key] of [
      [{ amountCents: 10.5 }, 'k'],
      [{ amountCents: '1000' }, 'k'],
      [{}, 'k'],
      [{ amountCents: 1000 }, undefined],
      [{ amountCents: 1000 }, '   '],
    ] as const) {
      const res = await post(orgId, bearer, payload, key);
      expect(res.status).toBe(400);
      expect(await body(res)).toEqual({ code: 'invalid_input' });
    }
    expect(checkouts()).toHaveLength(0);
    mode = 'closing';
    const closing = await post(orgId, bearer, { amountCents: 1000 }, 'k');
    expect(closing.status).toBe(409);
    const closed = await body(closing);
    expect(closed).toEqual({ code: 'org_closing' });
    expect(closed).not.toHaveProperty('checkoutUrl');
  });
});

// ── Idempotency and return addresses ────────────────────────────────────────

describe('one Checkout for a repeated request', () => {
  it('the same key answers the same url and leaves one purchase; a new key is a new Checkout', async () => {
    const { orgId, bearer } = await setup();
    const first = await body(await post(orgId, bearer, { amountCents: 1000 }, 'same'));
    const second = await body(await post(orgId, bearer, { amountCents: 1000 }, 'same'));
    expect(second).toEqual(first);
    expect(checkouts().map((c) => c.body?.['idempotencyKey'])).toEqual(['same', 'same']);
    expect(purchases).toHaveLength(1);
    const third = await body(await post(orgId, bearer, { amountCents: 1000 }, 'other'));
    expect(third).toEqual({ checkoutUrl: 'https://checkout.test/c/2' });
    expect(checkouts()[2]!.body?.['idempotencyKey']).toBe('other');
  });
});

describe('server-built return addresses', () => {
  it('are built from the configured origin, ignore the request, and follow a changed origin', async () => {
    const { orgId, bearer } = await setup();
    await startPurchase(
      gatewayRequest(
        url(orgId, 'purchases?successUrl=https://evil.test&cancelUrl=https://evil.test&return=x'),
        bearer,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': 'a' },
          body: JSON.stringify({
            amountCents: 1000,
            successUrl: 'https://evil.test',
            cancelUrl: 'https://evil.test',
            return: 'x',
          }),
        },
      ),
      ctx(orgId),
    );
    expect(checkouts()[0]!.body).toMatchObject({
      successUrl: `${GATEWAY_TEST_ORIGIN}/balance?org=${orgId}&purchase=paid`,
      cancelUrl: `${GATEWAY_TEST_ORIGIN}/balance?org=${orgId}&purchase=cancelled`,
    });
    setGatewayEnv('gateway-secret-0123456789abcdef0123456789', 'https://other-gateway.example');
    await post(orgId, bearer, { amountCents: 1000 }, 'b');
    expect(checkouts()[1]!.body).toMatchObject({
      successUrl: `https://other-gateway.example/balance?org=${orgId}&purchase=paid`,
      cancelUrl: `https://other-gateway.example/balance?org=${orgId}&purchase=cancelled`,
    });
  });
});

// ── Outages ─────────────────────────────────────────────────────────────────

describe('outages', () => {
  const OUTAGE: Array<[string, Call]> = [ROUTES[0]!, ROUTES[1]!, ROUTES[3]!];

  it.each(OUTAGE)(
    '%s: 503 api_balance_unavailable for a failing and a refusing motir-ai, then recovers',
    async (_n, call) => {
      const { orgId, bearer } = await setup();
      for (const m of ['fail', 'refuse'] as const) {
        mode = m;
        const res = await call(orgId, bearer);
        expect(res.status).toBe(503);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await body(res)).toEqual({ code: 'api_balance_unavailable' });
      }
      mode = 'up';
      expect((await call(orgId, bearer)).status).toBe(200);
    },
  );

  it.each(OUTAGE)('%s: 503 and no request when motir-ai is not configured', async (_n, call) => {
    const { orgId, bearer } = await setup();
    vi.stubEnv('MOTIR_AI_URL', '');
    let res = await call(orgId, bearer);
    expect(await body(res)).toEqual({ code: 'api_balance_unavailable' });
    vi.stubEnv('MOTIR_AI_URL', AI);
    vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', '');
    res = await call(orgId, bearer);
    expect(res.status).toBe(503);
    expect(wire()).toHaveLength(0);
  });
});

// ── Reading writes nothing ──────────────────────────────────────────────────

describe('return-shaped reads', () => {
  it('write nothing and change no figure or status', async () => {
    const { orgId, bearer } = await setup();
    await post(orgId, bearer, { amountCents: 1000 }, 'k');
    balance = 42;
    const before = JSON.stringify({ balance, purchases });
    seen = [];
    for (const marker of ['paid', 'cancelled', 'paid']) {
      const q = `?org=${orgId}&purchase=${marker}`;
      await getBalance(gatewayRequest(url(orgId, `balance${q}`), bearer), ctx(orgId));
      await listPurchases(gatewayRequest(url(orgId, `purchases${q}`), bearer), ctx(orgId));
    }
    expect(wire().length).toBe(6);
    expect(writes()).toHaveLength(0);
    expect(JSON.stringify({ balance, purchases })).toBe(before);
  });
});

// ── The settings path, unchanged ────────────────────────────────────────────

describe('the settings path and the gateway path share one list', () => {
  it('keeps its own return addresses, and each side sees the other’s purchase', async () => {
    const { orgId, userId, bearer } = await setup();
    session.userId = userId;
    session.organizationId = orgId;
    balance = 7_000_000;
    const started = await startApiBalancePurchase(1000);
    expect(started).toEqual({ ok: true, url: 'https://checkout.test/c/1' });
    expect(checkouts()[0]!.body).toMatchObject({
      successUrl: 'https://app.test/settings/organization/api-keys?checkout=success',
      cancelUrl: 'https://app.test/settings/organization/api-keys?checkout=cancel',
    });
    await selfServeApiService.startPurchase({
      organizationId: orgId,
      actorUserId: userId,
      amountCents: 600,
      successUrl: 'https://given.test/ok',
      cancelUrl: 'https://given.test/no',
      idempotencyKey: 'given',
    });
    expect(checkouts()[1]!.body).toMatchObject({
      successUrl: 'https://given.test/ok',
      cancelUrl: 'https://given.test/no',
    });
    await post(orgId, bearer, { amountCents: 700 }, 'viaGateway');

    const viaGateway = await body(
      await listPurchases(gatewayRequest(url(orgId, 'purchases'), bearer), ctx(orgId)),
    );
    const viaSettings = await selfServeApiService.listPurchases({
      organizationId: orgId,
      actorUserId: userId,
    });
    expect(viaGateway['purchases']).toEqual(viaSettings.purchases);
    expect((viaGateway['purchases'] as Purchase[]).map((p) => p.amountCents)).toEqual([
      1000, 600, 700,
    ]);
    const g = await body(
      await getBalance(gatewayRequest(url(orgId, 'balance'), bearer), ctx(orgId)),
    );
    const s = await selfServeApiService.getBalance({ organizationId: orgId, actorUserId: userId });
    expect(g['balanceMicroUsd']).toBe(s.apiBalanceMicroUsd);
  });
});

// ── No credit or plan row ───────────────────────────────────────────────────

describe('no credit, plan or pool path', () => {
  it('a full cycle touches only the three motir-ai paths and leaves the organization row alone', async () => {
    const { orgId, bearer } = await setup();
    const read = () =>
      adminDb.organization.findUniqueOrThrow({
        where: { id: orgId },
        select: { aiIncludedSeat: true, aiPlanLapsedAt: true, scaledTrackerSubscription: true },
      });
    const before = await read();
    await getBalance(gatewayRequest(url(orgId, 'balance'), bearer), ctx(orgId));
    await listPurchases(gatewayRequest(url(orgId, 'purchases'), bearer), ctx(orgId));
    await getQuote(
      gatewayRequest(url(orgId, 'purchases/quote?amountCents=1000'), bearer),
      ctx(orgId),
    );
    await post(orgId, bearer, { amountCents: 1000 }, 'k');
    expect(
      wire()
        .map((r) => `${r.method} ${r.url.pathname}`)
        .sort(),
    ).toEqual([
      'GET /v1/api-balance/purchases',
      'GET /v1/selfserve/balance',
      'POST /v1/api-balance/checkout-session',
    ]);
    expect(await read()).toEqual(before);
  });
});
