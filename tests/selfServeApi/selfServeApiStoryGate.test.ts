import { execSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { adminDb } from '../helpers/adminDb';

// THE INTEGRATION GATE OF THE API KEYS STORY (MOTIR-12943). Real Postgres for
// users, organizations, memberships, roles and the suspension flag, seeded through
// the repository's own services. The two external services are crossed ON THE WIRE:
// `fetch` is replaced by a recorder that answers motir-ai- and gateway-shaped
// bodies, so the clients (`lib/ai/motirAiClient.ts`, `lib/gateway/selfServeKeyClient.ts`)
// run for real and no case mocks either module. The seam list is resolved at run
// time by importing the shipped modules: a missing or renamed operation fails by name.
vi.mock('@/lib/billing/seatSync', () => ({ enqueueScaledTrackerSeatSync: vi.fn() }));

const motirAi = await import('@/lib/ai/motirAiClient');
const gateway = await import('@/lib/gateway/selfServeKeyClient');
const { selfServeApiService: svc } = await import('@/lib/services/selfServeApiService');
const { selfServePurchaseFee } = await import('@/lib/selfServeApi/fee');
const { sliceWindows } = await import('@/lib/selfServeApi/usageWindow');
const { workspacesService } = await import('@/lib/services/workspacesService');
const { organizationsService } = await import('@/lib/services/organizationsService');
const { createTestUser } = await import('../fixtures/userFixtures');
const { truncateAuthTables } = await import('../helpers/db');
const { OrganizationNotFoundError, OrganizationSuspendedError } =
  await import('@/lib/organizations/errors');
const E = await import('@/lib/selfServeApi/errors');
const GE = await import('@/lib/gateway/errors');

const AI = 'https://ai.test';
const GW = 'https://gateway.test';
const AI_TOKEN = 'ai-service-token';
const MINT_SECRET = 'mint-secret-selfserve';
const NOW = new Date('2026-12-17T12:00:00.000Z');
const DAY = 86_400_000;

// ── The recording wire ──────────────────────────────────────────────────────

interface Seen {
  method: string;
  url: URL;
  auth: string | null;
  body: unknown;
}
type Answer = { status?: number; json?: unknown; text?: string };
let seen: Seen[] = [];
let route: (req: Seen) => Answer | undefined = () => undefined;

function reply(a: Answer): Response {
  if (a.text !== undefined) {
    return new Response(a.text, {
      status: a.status ?? 200,
      headers: { 'content-type': 'text/html' },
    });
  }
  return new Response(JSON.stringify(a.json ?? {}), {
    status: a.status ?? 200,
    headers: { 'content-type': 'application/json' },
  });
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const headers = new Headers(init?.headers);
      const raw = typeof init?.body === 'string' ? init.body : null;
      const req: Seen = {
        method: init?.method ?? 'GET',
        url,
        auth: headers.get('authorization'),
        body: raw === null ? null : JSON.parse(raw),
      };
      seen.push(req);
      const answer = route(req);
      if (!answer) throw new Error(`unrouted request ${req.method} ${url.toString()}`);
      return reply(answer);
    }),
  );
}

const aiCalls = () => seen.filter((r) => r.url.origin === AI);
const gwCalls = () => seen.filter((r) => r.url.origin === GW);

// ── Seeding through the repo's own services ─────────────────────────────────

async function makeOrg() {
  const owner = await createTestUser();
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Acme',
    ownerUserId: owner.id,
  });
  const organizationId = (
    await adminDb.workspace.findUniqueOrThrow({ where: { id: workspace.id } })
  ).organizationId;
  const member = await createTestUser();
  const outsider = await createTestUser();
  await organizationsService.addMember({
    organizationId,
    userId: member.id,
    role: 'member',
    actorUserId: owner.id,
  });
  return { organizationId, owner, member, outsider };
}

let ctx: Awaited<ReturnType<typeof makeOrg>>;
let actor: { actorUserId: string; organizationId: string };

beforeEach(async () => {
  await truncateAuthTables();
  seen = [];
  route = () => undefined;
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', AI_TOKEN);
  vi.stubEnv('MOTIR_GATEWAY_URL', GW);
  vi.stubEnv('MOTIR_SELFSERVE_KEY_MINT_SECRET', MINT_SECRET);
  stubFetch();
  ctx = await makeOrg();
  actor = { actorUserId: ctx.owner.id, organizationId: ctx.organizationId };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
});

const gwKey = (over: Record<string, unknown> = {}) => ({
  keyId: 7,
  name: 'ci',
  prefix: 'sk-abc',
  status: 'active',
  createdAt: Math.floor((NOW.getTime() - 10 * DAY) / 1000),
  lastUsedAt: null,
  expiresAt: -1,
  quotaUsd: null,
  models: null,
  ...over,
});

const usageBody = (keys: unknown[], totals = { costMicroUsd: 0, tokens: 0, calls: 0 }) => ({
  coreOrganizationId: 'o',
  from: 'f',
  to: 't',
  bucket: 'day',
  buckets: [{ start: 's', ...totals, keys }],
  totals,
});

// ── The seam list ───────────────────────────────────────────────────────────

describe('the seam: every operation the story crosses exists', () => {
  const seams: Array<[string, Record<string, unknown>, string[]]> = [
    [
      'lib/ai/motirAiClient',
      motirAi as unknown as Record<string, unknown>,
      [
        'getSelfServeBalance',
        'getSelfServeUsage',
        'startApiBalancePurchase',
        'listApiBalancePurchases',
        'listPublicSelfServePrices',
      ],
    ],
    [
      'lib/gateway/selfServeKeyClient',
      gateway as unknown as Record<string, unknown>,
      ['mintSelfServeKey', 'listSelfServeKeys', 'revokeSelfServeKey', 'revokeSelfServeKeysForOrg'],
    ],
    [
      'lib/services/selfServeApiService',
      svc as unknown as Record<string, unknown>,
      [
        'getBalance',
        'previewFee',
        'listPurchases',
        'startPurchase',
        'mintKey',
        'listKeys',
        'revokeKey',
        'listModels',
        'getUsage',
      ],
    ],
  ];
  it.each(seams)('%s exports its operations', (name, mod, ops) => {
    for (const op of ops) expect(typeof mod[op], `${name}.${op}`).toBe('function');
  });
});

// ── The fee ─────────────────────────────────────────────────────────────────

describe('the purchase fee', () => {
  it.each([
    [500, 80, 580],
    [1000, 80, 1080],
    [1455, 80, 1535],
    [1500, 83, 1583],
    [10000, 550, 10550],
  ])('%i cents costs %i in fee, %i in total', (amount, fee, total) => {
    expect(svc.previewFee(amount)).toEqual({
      ok: true,
      amountCents: amount,
      feeCents: fee,
      totalCents: total,
    });
    expect(selfServePurchaseFee(amount)).toEqual(svc.previewFee(amount));
  });

  it('499 cents is below the minimum and opens no checkout', async () => {
    expect(svc.previewFee(499)).toEqual({ ok: false, reason: 'below_minimum' });
    await expect(
      svc.startPurchase({ ...actor, amountCents: 499, successUrl: 's', cancelUrl: 'c' }),
    ).rejects.toBeInstanceOf(E.SelfServeApiPurchaseRefusedError);
    expect(seen).toHaveLength(0);
  });
});

// ── Purchases and balance on the wire ───────────────────────────────────────

describe('motir-ai on the wire', () => {
  it('starts a purchase with the exact checkout body and the service token', async () => {
    route = () => ({ json: { url: 'https://checkout.stripe.test/c/1' } });
    const out = await svc.startPurchase({
      ...actor,
      amountCents: 1500,
      successUrl: 'https://app.test/ok',
      cancelUrl: 'https://app.test/no',
      idempotencyKey: 'idem-1',
    });
    expect(out).toEqual({ url: 'https://checkout.stripe.test/c/1' });
    const req = aiCalls()[0]!;
    expect(aiCalls()).toHaveLength(1);
    expect(req.method).toBe('POST');
    expect(req.url.pathname).toBe('/v1/api-balance/checkout-session');
    expect(req.auth).toBe(`Bearer ${AI_TOKEN}`);
    expect(req.body).toEqual({
      coreOrganizationId: ctx.organizationId,
      amountCents: 1500,
      successUrl: 'https://app.test/ok',
      cancelUrl: 'https://app.test/no',
      idempotencyKey: 'idem-1',
    });
  });

  it('maps motir-ai refusals: below minimum, above maximum and a closing organization', async () => {
    route = () => ({
      status: 409,
      json: {
        code: 'conflict',
        title: 'c',
        status: 409,
        detail: 'org_closing: the org is closing',
      },
    });
    await expect(
      svc.startPurchase({ ...actor, amountCents: 1000, successUrl: 's', cancelUrl: 'c' }),
    ).rejects.toMatchObject({ code: 'SELF_SERVE_API_PURCHASE_REFUSED', reason: 'org_closing' });
    route = () => ({
      status: 400,
      json: {
        code: 'validation_error',
        title: 'v',
        status: 400,
        detail: 'above_maximum: too much',
      },
    });
    await expect(
      svc.startPurchase({ ...actor, amountCents: 1000, successUrl: 's', cancelUrl: 'c' }),
    ).rejects.toMatchObject({ code: 'SELF_SERVE_API_PURCHASE_REFUSED', reason: 'above_maximum' });
  });

  it('passes purchases through unchanged, with the org, limit and cursor', async () => {
    const purchases = [
      {
        id: 'p1',
        amountCents: 1000,
        feeCents: 80,
        totalCents: 1080,
        status: 'paid',
        createdAt: '2026-12-01T00:00:00.000Z',
        paidAt: '2026-12-01T00:01:00.000Z',
      },
      {
        id: 'p2',
        amountCents: 500,
        feeCents: 80,
        totalCents: 580,
        status: 'open',
        createdAt: '2026-12-02T00:00:00.000Z',
        paidAt: null,
      },
    ];
    route = () => ({ json: { purchases, nextCursor: 'c2' } });
    const out = await svc.listPurchases({ ...actor, limit: 2, cursor: 'c1' });
    expect(out).toEqual({ purchases, nextCursor: 'c2' });
    const req = aiCalls()[0]!;
    expect(req.url.pathname).toBe('/v1/api-balance/purchases');
    expect(req.url.searchParams.get('coreOrganizationId')).toBe(ctx.organizationId);
    expect(req.url.searchParams.get('limit')).toBe('2');
    expect(req.url.searchParams.get('cursor')).toBe('c1');
  });

  it('asks for the balance of the settled organization and returns it exactly', async () => {
    route = () => ({ json: { apiBalanceMicroUsd: 12_345_678 } });
    expect(await svc.getBalance(actor)).toEqual({
      organizationId: ctx.organizationId,
      apiBalanceMicroUsd: 12_345_678,
    });
    const req = aiCalls()[0]!;
    expect(req.url.pathname).toBe('/v1/selfserve/balance');
    expect(req.url.searchParams.get('coreOrganizationId')).toBe(ctx.organizationId);
    expect(req.auth).toBe(`Bearer ${AI_TOKEN}`);
  });

  it('a failed balance read is unavailable, never zero', async () => {
    route = () => ({ status: 503, json: { code: 'unavailable', title: 'u', status: 503 } });
    await expect(svc.getBalance(actor)).rejects.toBeInstanceOf(E.SelfServeApiUnavailableError);
  });
});

// ── Usage ───────────────────────────────────────────────────────────────────

describe('usage', () => {
  it('joins rows to the listed keys, labels an unlisted id revoked, and keeps motir-ai totals', async () => {
    route = (r) => {
      if (r.url.pathname === '/v1/selfserve/usage') {
        return {
          json: usageBody(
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
          ),
        };
      }
      return { json: { coreOrganizationId: 'o', keys: [gwKey()] } };
    };
    const out = await svc.getUsage({
      ...actor,
      from: new Date(NOW.getTime() - 7 * DAY),
      to: NOW,
      bucket: 'day',
    });
    expect(out.totals).toEqual({ costMicroUsd: 4_000_000, tokens: 40, calls: 4 });
    const byId = Object.fromEntries(out.keys.map((k) => [k.selfServeKeyId, k]));
    expect(byId['7']).toMatchObject({ name: 'ci', prefix: 'sk-abc', status: 'active' });
    expect(byId['99']).toMatchObject({ name: null, status: 'revoked' });
    expect(out.models.map((m) => [m.model, m.costMicroUsd]).sort()).toEqual([
      ['m-a', 3_000_000],
      ['m-b', 1_000_000],
    ]);
    const usage = aiCalls().find((r) => r.url.pathname === '/v1/selfserve/usage');
    expect(usage?.url.searchParams.get('coreOrganizationId')).toBe(ctx.organizationId);
    expect(usage?.url.searchParams.get('bucket')).toBe('day');
  });

  it('an outage of the usage read alone leaves the keys listed with no spend', async () => {
    route = (r) =>
      r.url.origin === AI
        ? { status: 503, json: { code: 'unavailable', title: 'u', status: 503 } }
        : { json: { coreOrganizationId: 'o', keys: [gwKey()] } };
    const out = await svc.listKeys(actor, NOW);
    expect(out.spendUnavailable).toBe(true);
    expect(out.keys).toHaveLength(1);
    expect(out.keys[0]).toMatchObject({
      keyId: 7,
      quotaUsedMicroUsd: null,
      spendLast30DaysMicroUsd: null,
    });
  });

  it('a key older than 366 days is read in tiled windows, each at most 366 days', async () => {
    const created = new Date(NOW.getTime() - 800 * DAY);
    route = (r) => {
      if (r.url.pathname === '/v1/selfserve/usage') {
        return {
          json: usageBody(
            [{ selfServeKeyId: '7', costMicroUsd: 1_000_000, tokens: 1, calls: 1, models: [] }],
            { costMicroUsd: 1_000_000, tokens: 1, calls: 1 },
          ),
        };
      }
      return {
        json: {
          coreOrganizationId: 'o',
          keys: [gwKey({ createdAt: Math.floor(created.getTime() / 1000) })],
        },
      };
    };
    const out = await svc.listKeys(actor, NOW);
    const reads = aiCalls()
      .filter((r) => r.url.pathname === '/v1/selfserve/usage')
      .map((r) => ({
        from: Date.parse(r.url.searchParams.get('from')!),
        to: Date.parse(r.url.searchParams.get('to')!),
      }));
    const lifetime = reads
      .filter((w) => w.to - w.from !== 30 * DAY)
      .sort((a, b) => a.from - b.from);
    expect(lifetime.length).toBe(3);
    for (const w of lifetime) expect(w.to - w.from).toBeLessThanOrEqual(366 * DAY);
    for (let i = 1; i < lifetime.length; i++) expect(lifetime[i]!.from).toBe(lifetime[i - 1]!.to);
    expect(lifetime[0]!.from).toBeLessThanOrEqual(created.getTime());
    expect(lifetime[lifetime.length - 1]!.to).toBeGreaterThanOrEqual(NOW.getTime());
    // The quota used is the SUM across windows; the last 30 days is one read.
    expect(out.keys[0]!.quotaUsedMicroUsd).toBe(3_000_000);
    expect(out.keys[0]!.spendLast30DaysMicroUsd).toBe(1_000_000);
  });

  it('a young key is read in one lifetime window plus the 30-day read', async () => {
    route = (r) =>
      r.url.pathname === '/v1/selfserve/usage'
        ? { json: usageBody([]) }
        : { json: { coreOrganizationId: 'o', keys: [gwKey()] } };
    await svc.listKeys(actor, NOW);
    const reads = aiCalls().filter((r) => r.url.pathname === '/v1/selfserve/usage');
    // The lifetime span of a 10-day-old key is the last 30 days: one window, then the recent read.
    expect(reads).toHaveLength(2);
    for (const r of reads) {
      expect(
        Date.parse(r.url.searchParams.get('to')!) - Date.parse(r.url.searchParams.get('from')!),
      ).toBe(30 * DAY);
    }
  });

  it('slices a span with no gap and no overlap', () => {
    const from = new Date('2024-01-01T00:00:00Z');
    const to = new Date('2026-12-17T00:00:00Z');
    const slices = sliceWindows(from, to, 366);
    expect(slices[0]!.from).toEqual(from);
    expect(slices[slices.length - 1]!.to).toEqual(to);
    slices.forEach((s, i) => {
      expect(s.to.getTime() - s.from.getTime()).toBeLessThanOrEqual(366 * DAY);
      if (i > 0) expect(s.from).toEqual(slices[i - 1]!.to);
    });
  });
});

// ── The access gate, with real roles, before any request ────────────────────

describe('access: refused before any outbound request', () => {
  const ops: Array<[string, (a: typeof actor) => Promise<unknown>]> = [
    ['getBalance', (a) => svc.getBalance(a)],
    ['listPurchases', (a) => svc.listPurchases(a)],
    [
      'startPurchase',
      (a) => svc.startPurchase({ ...a, amountCents: 1000, successUrl: 's', cancelUrl: 'c' }),
    ],
    ['mintKey', (a) => svc.mintKey({ ...a, name: 'k' })],
    ['listKeys', (a) => svc.listKeys(a)],
    ['revokeKey', (a) => svc.revokeKey({ ...a, keyId: 1 })],
    ['listModels', (a) => svc.listModels(a)],
    [
      'getUsage',
      (a) => svc.getUsage({ ...a, from: new Date(NOW.getTime() - DAY), to: NOW, bucket: 'day' }),
    ],
  ];

  it.each(ops)('%s: a non-member is not-found', async (_n, run) => {
    await expect(run({ ...actor, actorUserId: ctx.outsider.id })).rejects.toBeInstanceOf(
      OrganizationNotFoundError,
    );
    expect(seen).toHaveLength(0);
  });

  it.each(ops)('%s: a plain member is forbidden', async (_n, run) => {
    await expect(run({ ...actor, actorUserId: ctx.member.id })).rejects.toBeInstanceOf(
      E.SelfServeApiForbiddenError,
    );
    expect(seen).toHaveLength(0);
  });

  it.each(ops)('%s: a suspended organization is refused', async (_n, run) => {
    await adminDb.organization.update({
      where: { id: ctx.organizationId },
      data: { suspendedAt: NOW, suspendedReason: 'fraud' },
    });
    await expect(run(actor)).rejects.toBeInstanceOf(OrganizationSuspendedError);
    expect(seen).toHaveLength(0);
  });

  it('two organizations are isolated: an owner of A cannot reach B', async () => {
    const other = await makeOrg();
    await expect(
      svc.getBalance({ actorUserId: ctx.owner.id, organizationId: other.organizationId }),
    ).rejects.toBeInstanceOf(OrganizationNotFoundError);
    await expect(
      svc.mintKey({ actorUserId: ctx.owner.id, organizationId: other.organizationId, name: 'x' }),
    ).rejects.toBeInstanceOf(OrganizationNotFoundError);
    expect(seen).toHaveLength(0);
  });
});

// ── The gateway on the wire ─────────────────────────────────────────────────

describe('the gateway on the wire', () => {
  it('mints with the mint secret, the settled org, no project field, and returns the secret once', async () => {
    route = () => ({
      status: 201,
      json: {
        key: 'sk-secret-value',
        keyId: 7,
        prefix: 'sk-abc',
        coreOrganizationId: ctx.organizationId,
        name: 'ci',
        expiresAt: -1,
        quotaUsd: 2.5,
        models: ['m-a'],
        lane: 'selfserve',
      },
    });
    const out = await svc.mintKey({ ...actor, name: 'ci', quotaUsd: 2.5, models: ['m-a'] }, NOW);
    expect(out).toMatchObject({
      secret: 'sk-secret-value',
      keyId: 7,
      prefix: 'sk-abc',
      name: 'ci',
      quotaMicroUsd: 2_500_000,
      models: ['m-a'],
    });
    const req = gwCalls()[0]!;
    expect(req.method).toBe('POST');
    expect(req.url.pathname).toBe('/api/motir/selfserve-keys');
    expect(req.auth).toBe(`Bearer ${MINT_SECRET}`);
    expect(req.body).toEqual({
      coreOrganizationId: ctx.organizationId,
      name: 'ci',
      expiresAt: 0,
      quotaUsd: 2.5,
      models: ['m-a'],
    });
    expect(Object.keys(req.body as object)).not.toContain('projectId');
  });

  it('maps the cap refusal to a typed key refusal carrying the gateway code', async () => {
    route = () => ({
      status: 409,
      json: { error: { code: 'selfserve_key_cap_reached', message: 'cap of 10 keys reached' } },
    });
    await expect(svc.mintKey({ ...actor, name: 'ci' }, NOW)).rejects.toMatchObject({
      code: 'SELF_SERVE_API_KEY_REFUSED',
      gatewayCode: 'selfserve_key_cap_reached',
    });
  });

  it('a 503 with a JSON error code is a refusal, an HTML 5xx is unavailable', async () => {
    route = () => ({
      status: 503,
      json: { error: { code: 'selfserve_disabled', message: 'off' } },
    });
    await expect(svc.mintKey({ ...actor, name: 'ci' }, NOW)).rejects.toBeInstanceOf(
      E.SelfServeApiKeyRefusedError,
    );
    route = () => ({ status: 502, text: '<html>Bad gateway</html>' });
    await expect(svc.mintKey({ ...actor, name: 'ci' }, NOW)).rejects.toBeInstanceOf(
      E.SelfServeApiUnavailableError,
    );
  });

  it('an unset mint secret sends no request at all', async () => {
    vi.stubEnv('MOTIR_SELFSERVE_KEY_MINT_SECRET', '');
    await expect(
      gateway.mintSelfServeKey({ coreOrganizationId: ctx.organizationId, name: 'ci' }),
    ).rejects.toBeInstanceOf(GE.GatewaySelfServeKeyConfigError);
    expect(seen).toHaveLength(0);
  });

  it('revokes only the organization’s own key, and never a foreign key id', async () => {
    route = (r) =>
      r.method === 'GET'
        ? { json: { coreOrganizationId: 'o', keys: [gwKey({ keyId: 7 })] } }
        : { json: { keyId: 7, revoked: 1 } };
    expect(await svc.revokeKey({ ...actor, keyId: 7 })).toEqual({ keyId: 7, revoked: true });
    const del = gwCalls().filter((r) => r.method === 'DELETE');
    expect(del).toHaveLength(1);
    expect(del[0]!.url.pathname).toBe('/api/motir/selfserve-keys/7');
    expect(del[0]!.auth).toBe(`Bearer ${MINT_SECRET}`);

    seen = [];
    await expect(svc.revokeKey({ ...actor, keyId: 4242 })).rejects.toBeInstanceOf(
      E.SelfServeApiKeyNotInOrgError,
    );
    expect(gwCalls().filter((r) => r.method === 'DELETE')).toHaveLength(0);
  });

  it('an already-revoked key succeeds as a no-op with no DELETE', async () => {
    route = () => ({
      json: { coreOrganizationId: 'o', keys: [gwKey({ keyId: 7, status: 'revoked' })] },
    });
    expect(await svc.revokeKey({ ...actor, keyId: 7 })).toEqual({ keyId: 7, revoked: false });
    expect(gwCalls().filter((r) => r.method === 'DELETE')).toHaveLength(0);
  });

  it('revokes every key of a suspended organization in one org-wide call', async () => {
    route = () => ({ json: { coreOrganizationId: ctx.organizationId, revoked: 3 } });
    const out = await gateway.revokeSelfServeKeysForOrg(ctx.organizationId);
    expect(out).toEqual({ coreOrganizationId: ctx.organizationId, revoked: 3 });
    const req = gwCalls()[0]!;
    expect(req.method).toBe('DELETE');
    expect(req.url.pathname).toBe('/api/motir/selfserve-keys');
    expect(req.url.searchParams.get('coreOrganizationId')).toBe(ctx.organizationId);
    expect(req.auth).toBe(`Bearer ${MINT_SECRET}`);
  });
});

// ── Boundaries and the catalogue ────────────────────────────────────────────

const ROOT = join(__dirname, '..', '..');
const SKIP = new Set(['node_modules', 'dist', '.next', 'generated']);
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

describe('secret boundaries', () => {
  const files = ['lib', 'app', 'components', 'packages']
    .flatMap((d) => sourceFiles(join(ROOT, d)))
    .map((full) => ({ path: relative(ROOT, full), text: readFileSync(full, 'utf8') }));
  const text = (p: string) => files.find((f) => f.path === p)?.text ?? '';

  it('the self-serve mint secret is named in exactly one server-only production module', () => {
    const readers = files
      .filter(
        ({ path, text: t }) =>
          path !== 'lib/test-selfserve-api-mock.ts' &&
          /['"]MOTIR_SELFSERVE_KEY_MINT_SECRET['"]/.test(t),
      )
      .map((f) => f.path);
    expect(readers).toEqual(['lib/gateway/selfServeKeyClient.ts']);
    expect(text('lib/gateway/selfServeKeyClient.ts').startsWith("import 'server-only';")).toBe(
      true,
    );
  });

  it('no client component names it', () => {
    const named = files
      .filter(({ text: t }) => /^['"]use client['"]/m.test(t))
      .filter(({ text: t }) => t.includes('MOTIR_SELFSERVE_KEY_MINT_SECRET'));
    expect(named.map((f) => f.path)).toEqual([]);
  });

  it('the self-serve client reads neither the app-key nor the run-key secret', () => {
    const client = text('lib/gateway/selfServeKeyClient.ts');
    expect(client).not.toContain('MOTIR_APP_KEY_MINT_SECRET');
    expect(client).not.toContain('MOTIR_RUN_KEY_MINT_SECRET');
  });

  it('the service reads none of the three secrets and names no session or pane resolver', () => {
    const service = text('lib/services/selfServeApiService.ts');
    expect(service.length).toBeGreaterThan(0);
    for (const s of [
      'MOTIR_SELFSERVE_KEY_MINT_SECRET',
      'MOTIR_APP_KEY_MINT_SECRET',
      'MOTIR_RUN_KEY_MINT_SECRET',
      'resolveActiveOrganizationForPane',
      'getSession',
    ]) {
      expect(service, s).not.toContain(s);
    }
  });
});

describe('the message catalogue', () => {
  it('every locale carries every key of the story', () => {
    expect(() =>
      execSync('pnpm i18n:status --check', { cwd: ROOT, stdio: 'pipe', timeout: 170_000 }),
    ).not.toThrow();
  }, 180_000);
});
