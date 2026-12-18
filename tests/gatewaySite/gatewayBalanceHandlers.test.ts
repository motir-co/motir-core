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

// The four balance routes under /api/gateway/orgs/[orgId] (Story MOTIR-12634 ·
// Subtask MOTIR-12986), through the real handlers and the real database. Only
// motir-ai's HTTP client is mocked — it is the external leaf; the access check,
// membership, suspension and the self-serve service all run for real.
const getSelfServeBalance = vi.fn();
const listApiBalancePurchases = vi.fn();
const startApiBalancePurchase = vi.fn();
vi.mock('@/lib/ai/motirAiClient', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai/motirAiClient')>()),
  getSelfServeBalance: (...a: unknown[]) => getSelfServeBalance(...a),
  listApiBalancePurchases: (...a: unknown[]) => listApiBalancePurchases(...a),
  startApiBalancePurchase: (...a: unknown[]) => startApiBalancePurchase(...a),
}));

const { GET: getBalance } = await import('@/app/api/gateway/orgs/[orgId]/balance/route');
const { GET: listPurchases, POST: startPurchase } =
  await import('@/app/api/gateway/orgs/[orgId]/purchases/route');
const { GET: getQuote } = await import('@/app/api/gateway/orgs/[orgId]/purchases/quote/route');
const { MotirAiApiBalancePurchaseRefusedError, MotirAiUnavailableError } =
  await import('@/lib/ai/errors');
const { SelfServeApiForbiddenError, SelfServeApiInvalidInputError } =
  await import('@/lib/selfServeApi/errors');
const { balanceErrorResponse, readQuoteAmount, readPurchaseAmount } =
  await import('@/lib/gatewaySite/balanceRoutes');

const saved = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

beforeEach(async () => {
  vi.clearAllMocks();
  await truncateAuthTables();
  configureGateway();
  await seedOAuthClients();
});
afterEach(() => setGatewayEnv(saved.secret, saved.origin));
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
  return { orgId, bearer: await storeGatewayToken(userId), userId };
}

const ctx = (orgId: string) => ({ params: Promise.resolve({ orgId }) });
const url = (orgId: string, tail: string) =>
  `http://localhost:3000/api/gateway/orgs/${orgId}/${tail}`;

async function json(res: Response) {
  return (await res.json()) as Record<string, unknown>;
}
function expectNoStore(res: Response) {
  expect(res.headers.get('cache-control')).toBe('no-store');
}

describe('GET balance', () => {
  it('answers the balance passed through unchanged, zero and negative included', async () => {
    const { orgId, bearer } = await setup('admin');
    for (const micro of [12_500_000, 0, -3_000_000]) {
      getSelfServeBalance.mockResolvedValueOnce({ apiBalanceMicroUsd: micro });
      const res = await getBalance(gatewayRequest(url(orgId, 'balance'), bearer), ctx(orgId));
      expect(res.status).toBe(200);
      expectNoStore(res);
      expect(await json(res)).toEqual({ organizationId: orgId, balanceMicroUsd: micro });
    }
    expect(getSelfServeBalance).toHaveBeenCalledWith(orgId);
  });

  it('refuses in the check order and never reaches motir-ai', async () => {
    const { orgId, bearer } = await setup('member');
    const none = await getBalance(gatewayRequest(url(orgId, 'balance')), ctx(orgId));
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe('Bearer');
    const plain = await getBalance(gatewayRequest(url(orgId, 'balance'), bearer), ctx(orgId));
    expect(plain.status).toBe(403);
    expect(await json(plain)).toEqual({ code: 'billing_required' });
    const other = await getBalance(gatewayRequest(url('nope', 'balance'), bearer), ctx('nope'));
    expect(await json(other)).toEqual({ code: 'not_a_member' });

    const owner = await setup('owner');
    await adminDb.organization.update({
      where: { id: owner.orgId },
      data: { suspendedAt: new Date() },
    });
    const suspended = await getBalance(
      gatewayRequest(url(owner.orgId, 'balance'), owner.bearer),
      ctx(owner.orgId),
    );
    expect(await json(suspended)).toEqual({ code: 'org_suspended' });
    expect(getSelfServeBalance).not.toHaveBeenCalled();
  });

  it('answers 503 api_balance_unavailable, never a zero, then recovers', async () => {
    const { orgId, bearer } = await setup();
    getSelfServeBalance.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    const down = await getBalance(gatewayRequest(url(orgId, 'balance'), bearer), ctx(orgId));
    expect(down.status).toBe(503);
    expectNoStore(down);
    expect(await json(down)).toEqual({ code: 'api_balance_unavailable' });
    getSelfServeBalance.mockResolvedValueOnce({ apiBalanceMicroUsd: 5 });
    const up = await getBalance(gatewayRequest(url(orgId, 'balance'), bearer), ctx(orgId));
    expect(await json(up)).toEqual({ organizationId: orgId, balanceMicroUsd: 5 });
  });
});

describe('GET purchases', () => {
  it('answers one page and reads only the cursor', async () => {
    const { orgId, bearer } = await setup();
    const row = {
      id: 'p1',
      amountCents: 1000,
      feeCents: 80,
      totalCents: 1080,
      status: 'paid',
      createdAt: '2026-12-01T00:00:00.000Z',
      paidAt: '2026-12-01T00:01:00.000Z',
    };
    listApiBalancePurchases.mockResolvedValueOnce({ purchases: [row], nextCursor: 'c2' });
    const res = await listPurchases(
      gatewayRequest(url(orgId, 'purchases?cursor=c1&limit=1&org=x'), bearer),
      ctx(orgId),
    );
    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(await json(res)).toEqual({ purchases: [row], nextCursor: 'c2' });
    expect(listApiBalancePurchases).toHaveBeenCalledWith({
      coreOrganizationId: orgId,
      limit: undefined,
      cursor: 'c1',
    });
  });

  it('starts without a cursor and answers 503 when motir-ai is down', async () => {
    const { orgId, bearer } = await setup();
    listApiBalancePurchases.mockResolvedValueOnce({ purchases: [], nextCursor: null });
    const ok = await listPurchases(gatewayRequest(url(orgId, 'purchases'), bearer), ctx(orgId));
    expect(await json(ok)).toEqual({ purchases: [], nextCursor: null });
    expect(listApiBalancePurchases).toHaveBeenCalledWith({
      coreOrganizationId: orgId,
      limit: undefined,
      cursor: undefined,
    });
    listApiBalancePurchases.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    const down = await listPurchases(gatewayRequest(url(orgId, 'purchases'), bearer), ctx(orgId));
    expect(down.status).toBe(503);
  });
});

describe('GET purchases/quote', () => {
  it('answers the preview verbatim and computes nothing itself', async () => {
    const { orgId, bearer } = await setup();
    for (const [amount, fee, total] of [
      [1000, 80, 1080],
      [10000, 550, 10550],
    ]) {
      const res = await getQuote(
        gatewayRequest(url(orgId, `purchases/quote?amountCents=${amount}`), bearer),
        ctx(orgId),
      );
      expect(res.status).toBe(200);
      expectNoStore(res);
      expect(await json(res)).toEqual({ amountCents: amount, feeCents: fee, totalCents: total });
    }
  });

  it('refuses each bad amount with its own code', async () => {
    const { orgId, bearer } = await setup();
    const ask = async (q: string) => {
      const res = await getQuote(
        gatewayRequest(url(orgId, `purchases/quote${q}`), bearer),
        ctx(orgId),
      );
      return [res.status, await json(res)] as const;
    };
    expect(await ask('')).toEqual([400, { code: 'invalid_input' }]);
    expect(await ask('?amountCents=abc')).toEqual([400, { code: 'invalid_input' }]);
    expect(await ask('?amountCents=499')).toEqual([
      400,
      { code: 'below_minimum', minimumCents: 500 },
    ]);
    expect(await ask('?amountCents=1000.5')).toEqual([
      400,
      { code: 'below_minimum', minimumCents: 500 },
    ]);
    expect(await ask('?amountCents=99999999')).toEqual([400, { code: 'above_maximum' }]);
  });

  it('is behind the check', async () => {
    const { orgId, bearer } = await setup('member');
    const res = await getQuote(
      gatewayRequest(url(orgId, 'purchases/quote?amountCents=1000'), bearer),
      ctx(orgId),
    );
    expect(res.status).toBe(403);
  });
});

describe('POST purchases', () => {
  const post = (orgId: string, bearer: string | undefined, body: unknown, key?: string) =>
    startPurchase(
      gatewayRequest(url(orgId, 'purchases'), bearer, {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      }),
      ctx(orgId),
    );

  it('builds both return addresses on the server and passes the key through', async () => {
    const { orgId, bearer } = await setup();
    startApiBalancePurchase.mockResolvedValue({ url: 'https://checkout.stripe.test/c1' });
    const res = await post(
      orgId,
      bearer,
      { amountCents: 1000, successUrl: 'https://evil.test' },
      'k-1',
    );
    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(await json(res)).toEqual({ checkoutUrl: 'https://checkout.stripe.test/c1' });
    expect(startApiBalancePurchase).toHaveBeenCalledWith({
      coreOrganizationId: orgId,
      amountCents: 1000,
      successUrl: `${GATEWAY_TEST_ORIGIN}/balance?org=${orgId}&purchase=paid`,
      cancelUrl: `${GATEWAY_TEST_ORIGIN}/balance?org=${orgId}&purchase=cancelled`,
      idempotencyKey: 'k-1',
    });
    await post(orgId, bearer, { amountCents: 1000 }, 'k-1');
    expect(startApiBalancePurchase).toHaveBeenCalledTimes(2);
  });

  it('refuses invalid input before any service call', async () => {
    const { orgId, bearer } = await setup();
    for (const [body, key] of [
      [{ amountCents: 1000 }, undefined],
      [{ amountCents: 1000 }, '   '],
      [{ amountCents: '1000' }, 'k'],
      [{ amountCents: 1000.5 }, 'k'],
      [{}, 'k'],
      ['not json', 'k'],
      [null, 'k'],
    ] as const) {
      const res = await post(orgId, bearer, body, key);
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({ code: 'invalid_input' });
    }
    expect(startApiBalancePurchase).not.toHaveBeenCalled();
  });

  it('passes the service refusals through', async () => {
    const { orgId, bearer } = await setup();
    const small = await post(orgId, bearer, { amountCents: 100 }, 'k');
    expect([small.status, await json(small)]).toEqual([
      400,
      { code: 'below_minimum', minimumCents: 500 },
    ]);
    const big = await post(orgId, bearer, { amountCents: 99_999_999 }, 'k');
    expect([big.status, await json(big)]).toEqual([400, { code: 'above_maximum' }]);
    startApiBalancePurchase.mockRejectedValueOnce(
      new MotirAiApiBalancePurchaseRefusedError('org_closing', 'closing'),
    );
    const closing = await post(orgId, bearer, { amountCents: 1000 }, 'k');
    expect([closing.status, await json(closing)]).toEqual([409, { code: 'org_closing' }]);
    startApiBalancePurchase.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    const down = await post(orgId, bearer, { amountCents: 1000 }, 'k');
    expect([down.status, await json(down)]).toEqual([503, { code: 'api_balance_unavailable' }]);
  });

  it('refuses 401 with the site unconfigured, before any address or Checkout', async () => {
    const { orgId, bearer } = await setup();
    setGatewayEnv(undefined, undefined);
    const res = await post(orgId, bearer, { amountCents: 1000 }, 'k');
    expect(res.status).toBe(401);
    expect(startApiBalancePurchase).not.toHaveBeenCalled();
  });

  it('is refused for a plain member', async () => {
    const { orgId, bearer } = await setup('member');
    const res = await post(orgId, bearer, { amountCents: 1000 }, 'k');
    expect([res.status, await json(res)]).toEqual([403, { code: 'billing_required' }]);
  });
});

describe('balanceRoutes helpers', () => {
  it('maps the service access errors to the check codes and unknown errors to null', async () => {
    const forbidden = balanceErrorResponse(new SelfServeApiForbiddenError());
    expect(forbidden?.status).toBe(403);
    expect(await forbidden?.json()).toEqual({ code: 'billing_required' });
    const invalid = balanceErrorResponse(new SelfServeApiInvalidInputError('request', 'x'));
    expect(invalid?.status).toBe(400);
    expect(balanceErrorResponse(new Error('boom'))).toBeNull();
    const { OrganizationNotFoundError, OrganizationSuspendedError } =
      await import('@/lib/organizations/errors');
    expect(await balanceErrorResponse(new OrganizationNotFoundError('o'))?.json()).toEqual({
      code: 'not_a_member',
    });
    expect(await balanceErrorResponse(new OrganizationSuspendedError('o', 'n'))?.json()).toEqual({
      code: 'org_suspended',
    });
  });

  it('reads amounts strictly', () => {
    expect(readQuoteAmount(null)).toBeNull();
    expect(readQuoteAmount(' ')).toBeNull();
    expect(readQuoteAmount('x')).toBeNull();
    expect(readQuoteAmount('1000')).toBe(1000);
    expect(readPurchaseAmount(5)).toBeNull();
    expect(readPurchaseAmount({ amountCents: 700 })).toBe(700);
  });
});
