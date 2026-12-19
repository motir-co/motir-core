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
  configureGateway,
  gatewayRequest,
  seedOAuthClients,
  setGatewayEnv,
  storeGatewayToken,
} from '../helpers/gatewayTokens';

// GET /api/gateway/orgs/[orgId]/usage (Story MOTIR-12635 · Subtask MOTIR-13045),
// through the real handler, access check and database; motir-ai's usage read and
// the gateway's key list are the mocked leaves.
const getSelfServeUsage = vi.fn();
vi.mock('@/lib/ai/motirAiClient', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai/motirAiClient')>()),
  getSelfServeUsage: (...a: unknown[]) => getSelfServeUsage(...a),
}));
const listSelfServeKeys = vi.fn();
vi.mock('@/lib/gateway/selfServeKeyClient', async (orig) => ({
  ...(await orig<typeof import('@/lib/gateway/selfServeKeyClient')>()),
  listSelfServeKeys: (...a: unknown[]) => listSelfServeKeys(...a),
}));
vi.mock('@/lib/billing/seatSync', () => ({ enqueueScaledTrackerSeatSync: vi.fn() }));

const { GET: getUsage } = await import('@/app/api/gateway/orgs/[orgId]/usage/route');
const { MotirAiUnavailableError } = await import('@/lib/ai/errors');

const saved = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

beforeEach(async () => {
  getSelfServeUsage.mockReset();
  listSelfServeKeys.mockReset();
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
  return { orgId, bearer: await storeGatewayToken(userId) };
}

const ctx = (orgId: string) => ({ params: Promise.resolve({ orgId }) });
const DAY = '&from=2026-12-01T00:00:00.000Z&to=2026-12-08T00:00:00.000Z';
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
const call = (orgId: string, bearer: string | undefined, q: string) =>
  getUsage(
    gatewayRequest(`http://localhost:3000/api/gateway/orgs/${orgId}/usage?${q}`, bearer),
    ctx(orgId),
  );

const read = {
  coreOrganizationId: 'o',
  from: '2026-12-01T00:00:00.000Z',
  to: '2026-12-08T00:00:00.000Z',
  bucket: 'day',
  buckets: [
    {
      start: '2026-12-02T00:00:00.000Z',
      costMicroUsd: 3_000_000,
      tokens: 10,
      calls: 2,
      keys: [
        {
          selfServeKeyId: '7',
          costMicroUsd: 2_000_000,
          tokens: 6,
          calls: 1,
          models: [{ model: 'gpt-x', costMicroUsd: 2_000_000, tokens: 6, calls: 1 }],
        },
        {
          selfServeKeyId: '99',
          costMicroUsd: 1_000_000,
          tokens: 4,
          calls: 1,
          models: [{ model: 'gpt-y', costMicroUsd: 1_000_000, tokens: 4, calls: 1 }],
        },
      ],
    },
  ],
  totals: { costMicroUsd: 3_000_000, tokens: 10, calls: 2 },
};

describe('GET usage', () => {
  it('answers the service DTO: per key and per model, a removed key as revoked, totals kept', async () => {
    const { orgId, bearer } = await setup('admin');
    getSelfServeUsage.mockResolvedValue(read);
    listSelfServeKeys.mockResolvedValue({
      keys: [
        {
          keyId: 7,
          name: 'laptop',
          prefix: 'sk-abc',
          status: 'active',
          createdAt: null,
          lastUsedAt: null,
          expiresAt: null,
          quotaUsd: null,
          models: null,
        },
      ],
    });
    const res = await call(orgId, bearer, `bucket=day${DAY}&org=other`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const answer = await json(res);
    expect(answer).toMatchObject({
      from: read.from,
      to: read.to,
      bucket: 'day',
      totals: { costMicroUsd: 3_000_000, tokens: 10, calls: 2 },
    });
    expect(answer).not.toHaveProperty('buckets');
    const keys = answer.keys as Array<Record<string, unknown>>;
    expect(keys.map((k) => [k.selfServeKeyId, k.status, k.name])).toEqual([
      ['7', 'active', 'laptop'],
      ['99', 'revoked', null],
    ]);
    expect(answer.models).toEqual([
      { model: 'gpt-x', costMicroUsd: 2_000_000, tokens: 6, calls: 1 },
      { model: 'gpt-y', costMicroUsd: 1_000_000, tokens: 4, calls: 1 },
    ]);
    expect(getSelfServeUsage).toHaveBeenCalledWith({
      coreOrganizationId: orgId,
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-08T00:00:00.000Z',
      bucket: 'day',
    });
  });

  it('serves an hour window and an empty window as an empty state, not an error', async () => {
    const { orgId, bearer } = await setup();
    getSelfServeUsage.mockResolvedValue({
      ...read,
      bucket: 'hour',
      buckets: [],
      totals: { costMicroUsd: 0, tokens: 0, calls: 0 },
    });
    listSelfServeKeys.mockResolvedValue({ keys: [] });
    const res = await call(
      orgId,
      bearer,
      'bucket=hour&from=2026-12-01T00:00:00.000Z&to=2026-12-02T00:00:00.000Z',
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ keys: [], models: [] });
  });

  it.each([
    ['bucket missing', 'from=2026-12-01T00:00:00.000Z&to=2026-12-02T00:00:00.000Z'],
    ['bucket blank', `bucket=${DAY}`],
    ['bucket unknown', `bucket=week${DAY}`],
    ['from missing', 'bucket=day&to=2026-12-02T00:00:00.000Z'],
    ['to blank', 'bucket=day&from=2026-12-01T00:00:00.000Z&to='],
    ['from unparseable', 'bucket=day&from=yesterday&to=2026-12-02T00:00:00.000Z'],
    ['reversed', 'bucket=day&from=2026-12-02T00:00:00.000Z&to=2026-12-01T00:00:00.000Z'],
    ['too long for day', 'bucket=day&from=2025-01-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z'],
    ['too long for hour', 'bucket=hour&from=2026-10-01T00:00:00.000Z&to=2026-12-01T00:00:00.000Z'],
  ])('answers 400 invalid_window for %s and reads no spend', async (_name, query) => {
    const { orgId, bearer } = await setup();
    const res = await call(orgId, bearer, query);
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await json(res)).toEqual({ code: 'invalid_window' });
    expect(getSelfServeUsage).not.toHaveBeenCalled();
  });

  it('answers 503 api_usage_unavailable, never zero totals', async () => {
    const { orgId, bearer } = await setup();
    getSelfServeUsage.mockRejectedValue(new MotirAiUnavailableError('down'));
    const res = await call(orgId, bearer, `bucket=day${DAY}`);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await json(res)).toEqual({ code: 'api_usage_unavailable' });
  });

  it('checks access before the window: a plain member with a bad window is billing_required', async () => {
    const plain = await setup('member');
    const res = await call(plain.orgId, plain.bearer, 'bucket=nope');
    expect(res.status).toBe(403);
    expect(await json(res)).toEqual({ code: 'billing_required' });
    const none = await call(plain.orgId, undefined, `bucket=day${DAY}`);
    expect(none.status).toBe(401);
    expect(await json(none)).toEqual({ code: 'unauthorized' });
    const stranger = await call('nope', plain.bearer, `bucket=day${DAY}`);
    expect(await json(stranger)).toEqual({ code: 'not_a_member' });
    const owner = await setup();
    await adminDb.organization.update({
      where: { id: owner.orgId },
      data: { suspendedAt: new Date() },
    });
    const suspended = await call(owner.orgId, owner.bearer, `bucket=day${DAY}`);
    expect(await json(suspended)).toEqual({ code: 'org_suspended' });
    expect(getSelfServeUsage).not.toHaveBeenCalled();
  });

  it('ignores an org id in the query', async () => {
    const { orgId, bearer } = await setup();
    const other = await setup();
    getSelfServeUsage.mockResolvedValue(read);
    listSelfServeKeys.mockResolvedValue({ keys: [] });
    await call(orgId, bearer, `bucket=day${DAY}&orgId=${other.orgId}`);
    expect(getSelfServeUsage.mock.calls[0]![0]).toMatchObject({ coreOrganizationId: orgId });
  });
});
