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

// The three key routes under /api/gateway/orgs/[orgId] (Story MOTIR-12635 · Subtask
// MOTIR-13043), through the real handlers, access check and database. Only the two
// external leaves are mocked: the gateway's key client and motir-ai's usage read.
const mintSelfServeKey = vi.fn();
const listSelfServeKeys = vi.fn();
const revokeSelfServeKey = vi.fn();
vi.mock('@/lib/gateway/selfServeKeyClient', async (orig) => ({
  ...(await orig<typeof import('@/lib/gateway/selfServeKeyClient')>()),
  mintSelfServeKey: (...a: unknown[]) => mintSelfServeKey(...a),
  listSelfServeKeys: (...a: unknown[]) => listSelfServeKeys(...a),
  revokeSelfServeKey: (...a: unknown[]) => revokeSelfServeKey(...a),
}));
const getSelfServeUsage = vi.fn();
vi.mock('@/lib/ai/motirAiClient', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai/motirAiClient')>()),
  getSelfServeUsage: (...a: unknown[]) => getSelfServeUsage(...a),
}));
vi.mock('@/lib/billing/seatSync', () => ({ enqueueScaledTrackerSeatSync: vi.fn() }));

const { GET: listKeys, POST: mintKey } = await import('@/app/api/gateway/orgs/[orgId]/keys/route');
const { DELETE: revokeKey } = await import('@/app/api/gateway/orgs/[orgId]/keys/[keyId]/route');
const { MotirAiUnavailableError } = await import('@/lib/ai/errors');
const { GatewaySelfServeKeyRefusedError, GatewaySelfServeKeyUnavailableError } =
  await import('@/lib/gateway/errors');
const E = await import('@/lib/selfServeApi/errors');
const { OrganizationNotFoundError, OrganizationSuspendedError } =
  await import('@/lib/organizations/errors');
const { selfServeErrorResponse, refuseSelfServe, readMintBody, selfServeRefusal } =
  await import('@/lib/gatewaySite/selfServeRoutes');
const { GatewayAccessError } = await import('@/lib/gatewaySite/errors');

const saved = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

beforeEach(async () => {
  vi.clearAllMocks();
  mintSelfServeKey.mockReset();
  listSelfServeKeys.mockReset();
  revokeSelfServeKey.mockReset();
  getSelfServeUsage.mockReset();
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

const ctx = (orgId: string, keyId?: string) => ({
  params: Promise.resolve(keyId === undefined ? { orgId } : { orgId, keyId }),
});
const url = (orgId: string, tail = 'keys') =>
  `http://localhost:3000/api/gateway/orgs/${orgId}/${tail}`;
const body = (value: unknown) => ({ method: 'POST', body: JSON.stringify(value) });
const noStore = (res: Response) => expect(res.headers.get('cache-control')).toBe('no-store');
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

const GW_KEY = {
  keyId: 7,
  name: 'laptop',
  prefix: 'sk-abc',
  status: 'active',
  createdAt: new Date('2026-12-10T00:00:00.000Z'),
  lastUsedAt: null,
  expiresAt: null,
  quotaUsd: 2,
  models: ['gpt-x'],
};
const usageRead = (cost: Record<string, number>) => ({
  coreOrganizationId: 'o',
  from: 'f',
  to: 't',
  bucket: 'day',
  buckets: [
    {
      start: '2026-12-18T00:00:00.000Z',
      costMicroUsd: 0,
      tokens: 1,
      calls: 1,
      keys: Object.entries(cost).map(([id, c]) => ({
        selfServeKeyId: id,
        costMicroUsd: c,
        tokens: 1,
        calls: 1,
        models: [],
      })),
    },
  ],
  totals: { costMicroUsd: 0, tokens: 0, calls: 0 },
});

describe('GET keys', () => {
  it('answers the service DTO unchanged: both figures, no secret, no-store', async () => {
    const { orgId, bearer } = await setup('admin');
    listSelfServeKeys.mockResolvedValue({ keys: [GW_KEY] });
    getSelfServeUsage.mockResolvedValue(usageRead({ '7': 1_500_000 }));
    const res = await listKeys(gatewayRequest(url(orgId), bearer), ctx(orgId));
    expect(res.status).toBe(200);
    noStore(res);
    const answer = await json(res);
    expect(answer.spendUnavailable).toBe(false);
    const [key] = answer.keys as Array<Record<string, unknown>>;
    expect(Object.keys(key!).sort()).toEqual(
      [
        'keyId',
        'name',
        'prefix',
        'status',
        'createdAt',
        'lastUsedAt',
        'expiresAt',
        'models',
        'quotaMicroUsd',
        'quotaUsedMicroUsd',
        'spendLast30DaysMicroUsd',
      ].sort(),
    );
    expect(key).toMatchObject({
      keyId: 7,
      quotaMicroUsd: 2_000_000,
      quotaUsedMicroUsd: 1_500_000,
      spendLast30DaysMicroUsd: 1_500_000,
    });
    expect(JSON.stringify(answer)).not.toContain('secret');
    expect(listSelfServeKeys).toHaveBeenCalledWith(orgId);
  });

  it('marks spend unavailable, with null figures, when motir-ai is down', async () => {
    const { orgId, bearer } = await setup();
    listSelfServeKeys.mockResolvedValue({ keys: [GW_KEY] });
    getSelfServeUsage.mockRejectedValue(new MotirAiUnavailableError('down'));
    const res = await listKeys(gatewayRequest(url(orgId), bearer), ctx(orgId));
    expect(res.status).toBe(200);
    const answer = await json(res);
    expect(answer.spendUnavailable).toBe(true);
    expect((answer.keys as Array<Record<string, unknown>>)[0]).toMatchObject({
      quotaUsedMicroUsd: null,
      spendLast30DaysMicroUsd: null,
    });
  });

  it('answers an empty list as an empty list', async () => {
    const { orgId, bearer } = await setup();
    listSelfServeKeys.mockResolvedValue({ keys: [] });
    const res = await listKeys(gatewayRequest(url(orgId), bearer), ctx(orgId));
    expect(await json(res)).toEqual({ keys: [], spendUnavailable: false });
  });

  it('answers 503 api_keys_unavailable when the gateway cannot list, never an empty list', async () => {
    const { orgId, bearer } = await setup();
    listSelfServeKeys.mockRejectedValue(new GatewaySelfServeKeyUnavailableError('down'));
    const res = await listKeys(gatewayRequest(url(orgId), bearer), ctx(orgId));
    expect(res.status).toBe(503);
    noStore(res);
    expect(await json(res)).toEqual({ code: 'api_keys_unavailable' });
  });

  it('refuses in the check order and never reaches the gateway', async () => {
    const plain = await setup('member');
    const none = await listKeys(gatewayRequest(url(plain.orgId)), ctx(plain.orgId));
    expect(none.status).toBe(401);
    const member = await listKeys(gatewayRequest(url(plain.orgId), plain.bearer), ctx(plain.orgId));
    expect(member.status).toBe(403);
    expect(await json(member)).toEqual({ code: 'billing_required' });
    const other = await listKeys(gatewayRequest(url('nope'), plain.bearer), ctx('nope'));
    expect(await json(other)).toEqual({ code: 'not_a_member' });
    const owner = await setup('owner');
    await adminDb.organization.update({
      where: { id: owner.orgId },
      data: { suspendedAt: new Date() },
    });
    const suspended = await listKeys(
      gatewayRequest(url(owner.orgId), owner.bearer),
      ctx(owner.orgId),
    );
    expect(await json(suspended)).toEqual({ code: 'org_suspended' });
    expect(listSelfServeKeys).not.toHaveBeenCalled();
  });
});

describe('POST keys', () => {
  const minted = {
    key: 'sk-secret-value',
    keyId: 9,
    prefix: 'sk-sec',
    coreOrganizationId: 'o',
    name: 'laptop',
    expiresAt: null,
    quotaUsd: null,
    models: null,
  };

  it('mints for the path org with no project, converting micro-dollars to dollars', async () => {
    const { orgId, bearer } = await setup();
    mintSelfServeKey.mockResolvedValue({ ...minted, quotaUsd: 2.5 });
    const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const res = await mintKey(
      gatewayRequest(url(orgId), bearer, {
        ...body({
          name: 'laptop',
          expiresAt: future,
          quotaMicroUsd: 2_500_000,
          models: ['gpt-x'],
          coreOrganizationId: 'someone-else',
          projectId: 'p1',
        }),
      }),
      ctx(orgId),
    );
    expect(res.status).toBe(200);
    noStore(res);
    expect(await json(res)).toMatchObject({
      secret: 'sk-secret-value',
      keyId: 9,
      prefix: 'sk-sec',
      name: 'laptop',
      quotaMicroUsd: 2_500_000,
    });
    const input = mintSelfServeKey.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).toMatchObject({
      coreOrganizationId: orgId,
      name: 'laptop',
      quotaUsd: 2.5,
      models: ['gpt-x'],
    });
    expect(input.expiresAt).toEqual(new Date(future));
    expect(Object.keys(input)).not.toContain('projectId');
  });

  it('treats an empty models array as no allowlist and omits absent fields', async () => {
    const { orgId, bearer } = await setup();
    mintSelfServeKey.mockResolvedValue(minted);
    await mintKey(gatewayRequest(url(orgId), bearer, body({ name: 'a', models: [] })), ctx(orgId));
    expect(mintSelfServeKey.mock.calls[0]![0]).toMatchObject({ models: null });
    mintSelfServeKey.mockClear();
    await mintKey(
      gatewayRequest(url(orgId), bearer, body({ name: 'b', expiresAt: null, quotaMicroUsd: null })),
      ctx(orgId),
    );
    expect(mintSelfServeKey.mock.calls[0]![0]).toMatchObject({ name: 'b', quotaUsd: undefined });
  });

  it.each([
    [null, 'request'],
    [[1], 'request'],
    [{}, 'name'],
    [{ name: 5 }, 'name'],
    [{ name: 'a', expiresAt: 'not a date' }, 'expiresAt'],
    [{ name: 'a', expiresAt: 5 }, 'expiresAt'],
    [{ name: 'a', quotaMicroUsd: 0 }, 'quotaUsd'],
    [{ name: 'a', quotaMicroUsd: 1.5 }, 'quotaUsd'],
    [{ name: 'a', quotaMicroUsd: '5' }, 'quotaUsd'],
    [{ name: 'a', models: 'gpt' }, 'models'],
    [{ name: 'a', models: [1] }, 'models'],
  ])('refuses the body %j with field %s and calls nothing', async (value, field) => {
    const { orgId, bearer } = await setup();
    const res = await mintKey(gatewayRequest(url(orgId), bearer, body(value)), ctx(orgId));
    expect(res.status).toBe(400);
    noStore(res);
    expect(await json(res)).toEqual({ code: 'invalid_key_request', field });
    expect(mintSelfServeKey).not.toHaveBeenCalled();
  });

  it('refuses a body that is not JSON with field request', async () => {
    const { orgId, bearer } = await setup();
    const res = await mintKey(
      gatewayRequest(url(orgId), bearer, { method: 'POST', body: '{nope' }),
      ctx(orgId),
    );
    expect(await json(res)).toEqual({ code: 'invalid_key_request', field: 'request' });
  });

  it("passes the service's refusals through with the service's own field names", async () => {
    const { orgId, bearer } = await setup();
    const blank = await mintKey(
      gatewayRequest(url(orgId), bearer, body({ name: '  ' })),
      ctx(orgId),
    );
    expect(await json(blank)).toEqual({ code: 'invalid_key_request', field: 'name' });
    const past = await mintKey(
      gatewayRequest(url(orgId), bearer, body({ name: 'a', expiresAt: '2020-01-01T00:00:00Z' })),
      ctx(orgId),
    );
    expect(await json(past)).toEqual({ code: 'invalid_key_request', field: 'expiresAt' });
    const model = await mintKey(
      gatewayRequest(url(orgId), bearer, body({ name: 'a', models: ['a,b'] })),
      ctx(orgId),
    );
    expect(await json(model)).toEqual({ code: 'invalid_key_request', field: 'models' });
    expect(mintSelfServeKey).not.toHaveBeenCalled();
  });

  it('answers the cap refusal with the gateway’s own reason nested, and no secret', async () => {
    const { orgId, bearer } = await setup();
    mintSelfServeKey.mockRejectedValue(
      new GatewaySelfServeKeyRefusedError(409, 'selfserve_key_cap_reached', 'too many keys'),
    );
    const res = await mintKey(gatewayRequest(url(orgId), bearer, body({ name: 'a' })), ctx(orgId));
    expect(res.status).toBe(409);
    noStore(res);
    expect(await json(res)).toEqual({
      code: 'selfserve_key_cap_reached',
      reason: { code: 'selfserve_key_cap_reached', message: 'too many keys' },
    });
  });

  it('answers another gateway refusal and an unreachable gateway as 503 without its message', async () => {
    const { orgId, bearer } = await setup();
    mintSelfServeKey.mockRejectedValueOnce(
      new GatewaySelfServeKeyRefusedError(503, 'selfserve_keys_not_configured', 'sk-leak'),
    );
    const refused = await mintKey(
      gatewayRequest(url(orgId), bearer, body({ name: 'a' })),
      ctx(orgId),
    );
    expect(refused.status).toBe(503);
    expect(await json(refused)).toEqual({ code: 'api_keys_unavailable' });
    mintSelfServeKey.mockRejectedValueOnce(new GatewaySelfServeKeyUnavailableError('down'));
    const down = await mintKey(gatewayRequest(url(orgId), bearer, body({ name: 'a' })), ctx(orgId));
    expect(await json(down)).toEqual({ code: 'api_keys_unavailable' });
  });

  it('refuses a plain member before reading the body', async () => {
    const { orgId, bearer } = await setup('member');
    const res = await mintKey(gatewayRequest(url(orgId), bearer, body({ name: 'a' })), ctx(orgId));
    expect(res.status).toBe(403);
    expect(mintSelfServeKey).not.toHaveBeenCalled();
  });
});

describe('DELETE keys/[keyId]', () => {
  const del = (orgId: string, bearer: string, keyId: string) =>
    revokeKey(
      gatewayRequest(url(orgId, `keys/${keyId}`), bearer, { method: 'DELETE' }),
      ctx(orgId, keyId),
    );

  it('revokes a listed key, and answers revoked:false for one already revoked', async () => {
    const { orgId, bearer } = await setup();
    listSelfServeKeys.mockResolvedValue({
      keys: [GW_KEY, { ...GW_KEY, keyId: 8, status: 'revoked' }],
    });
    revokeSelfServeKey.mockResolvedValue({ keyId: 7, revoked: true });
    const ok = await del(orgId, bearer, '7');
    expect(ok.status).toBe(200);
    noStore(ok);
    expect(await json(ok)).toEqual({ keyId: 7, revoked: true });
    expect(revokeSelfServeKey).toHaveBeenCalledWith(7);
    revokeSelfServeKey.mockClear();
    const again = await del(orgId, bearer, '8');
    expect(await json(again)).toEqual({ keyId: 8, revoked: false });
    expect(revokeSelfServeKey).not.toHaveBeenCalled();
  });

  it("answers 404 key_not_found for another org's key and sends no revoke", async () => {
    const { orgId, bearer } = await setup();
    listSelfServeKeys.mockResolvedValue({ keys: [GW_KEY] });
    const res = await del(orgId, bearer, '99');
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ code: 'key_not_found' });
    expect(revokeSelfServeKey).not.toHaveBeenCalled();
  });

  it.each(['0', '-1', '1.5', 'abc', '9007199254740993', '1e3', ''])(
    'answers 404 key_not_found for the segment %j with no service call',
    async (segment) => {
      const { orgId, bearer } = await setup();
      const res = await del(orgId, bearer, segment);
      expect(res.status).toBe(404);
      expect(await json(res)).toEqual({ code: 'key_not_found' });
      expect(listSelfServeKeys).not.toHaveBeenCalled();
    },
  );

  it('refuses a plain member, answers 503 when the gateway is down', async () => {
    const plain = await setup('member');
    expect((await del(plain.orgId, plain.bearer, '7')).status).toBe(403);
    const { orgId, bearer } = await setup();
    listSelfServeKeys.mockRejectedValue(new GatewaySelfServeKeyUnavailableError('down'));
    const down = await del(orgId, bearer, '7');
    expect(down.status).toBe(503);
    expect(await json(down)).toEqual({ code: 'api_keys_unavailable' });
  });
});

describe('the shared mapping', () => {
  it('maps the service’s access errors to the check’s three 403 codes for both families', async () => {
    for (const family of ['keys', 'usage'] as const) {
      const cases: Array<[unknown, string]> = [
        [new E.SelfServeApiForbiddenError(), 'billing_required'],
        [new OrganizationNotFoundError('o'), 'not_a_member'],
        [new OrganizationSuspendedError('o', 'Org'), 'org_suspended'],
        [new GatewayAccessError('unauthorized'), 'unauthorized'],
      ];
      for (const [err, code] of cases) {
        const res = selfServeErrorResponse(err, family)!;
        expect(res.status).toBe(code === 'unauthorized' ? 401 : 403);
        expect(await res.json()).toMatchObject({ code });
      }
    }
  });

  it('words the two family-specific refusals per family', async () => {
    const invalid = new E.SelfServeApiInvalidInputError('window', 'bad');
    expect(await selfServeErrorResponse(invalid, 'usage')!.json()).toEqual({
      code: 'invalid_window',
    });
    expect(await selfServeErrorResponse(invalid, 'keys')!.json()).toEqual({
      code: 'invalid_key_request',
      field: 'request',
    });
    const down = new E.SelfServeApiUnavailableError('motir_ai', 'unreachable', 'x');
    expect(await selfServeErrorResponse(down, 'usage')!.json()).toEqual({
      code: 'api_usage_unavailable',
    });
    expect(await selfServeErrorResponse(down, 'keys')!.json()).toEqual({
      code: 'api_keys_unavailable',
    });
    expect(
      await selfServeErrorResponse(new E.SelfServeApiKeyNotInOrgError(3), 'keys')!.json(),
    ).toEqual({
      code: 'key_not_found',
    });
  });

  it('knows no other failure, and refuseSelfServe rethrows it', () => {
    expect(selfServeErrorResponse(new Error('x'), 'keys')).toBeNull();
    expect(() => refuseSelfServe(new Error('x'), 'usage')).toThrow('x');
    expect(selfServeRefusal(404, 'key_not_found').status).toBe(404);
  });

  it('reads a mint body: the four fields only', () => {
    expect(readMintBody({ name: 'a', extra: 1 })).toEqual({ ok: true, name: 'a' });
  });
});
