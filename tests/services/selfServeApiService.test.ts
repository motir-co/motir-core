import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { adminDb } from '../helpers/adminDb';
import type { RawSelfServeUsage } from '@/lib/ai/motirAiClient';

// THE SELF-SERVE API SERVICE (MOTIR-12938). The two clients (motir-ai, gateway) are
// the external HTTP leaves and are mocked; organizations, memberships and the
// suspension flag run through the real services and real Postgres, because the
// access gate is the thing most worth proving: non-member, plain member, owner,
// suspended organization and two-organization isolation.
const getSelfServeBalance = vi.fn();
const getSelfServeUsage = vi.fn();
const listApiBalancePurchases = vi.fn();
const startApiBalancePurchase = vi.fn();
const listPublicSelfServePrices = vi.fn();
vi.mock('@/lib/ai/motirAiClient', () => ({
  getSelfServeBalance: (...a: unknown[]) => getSelfServeBalance(...a),
  getSelfServeUsage: (...a: unknown[]) => getSelfServeUsage(...a),
  listApiBalancePurchases: (...a: unknown[]) => listApiBalancePurchases(...a),
  startApiBalancePurchase: (...a: unknown[]) => startApiBalancePurchase(...a),
  listPublicSelfServePrices: (...a: unknown[]) => listPublicSelfServePrices(...a),
}));
const mintSelfServeKey = vi.fn();
const listSelfServeKeys = vi.fn();
const revokeSelfServeKey = vi.fn();
vi.mock('@/lib/gateway/selfServeKeyClient', async (orig) => ({
  ...(await orig<typeof import('@/lib/gateway/selfServeKeyClient')>()),
  mintSelfServeKey: (...a: unknown[]) => mintSelfServeKey(...a),
  listSelfServeKeys: (...a: unknown[]) => listSelfServeKeys(...a),
  revokeSelfServeKey: (...a: unknown[]) => revokeSelfServeKey(...a),
}));
vi.mock('@/lib/billing/seatSync', () => ({ enqueueScaledTrackerSeatSync: vi.fn() }));

const { selfServeApiService: svc } = await import('@/lib/services/selfServeApiService');
const { workspacesService } = await import('@/lib/services/workspacesService');
const { organizationsService } = await import('@/lib/services/organizationsService');
const { createTestUser } = await import('../fixtures/userFixtures');
const { truncateAuthTables } = await import('../helpers/db');
const { OrganizationNotFoundError, OrganizationSuspendedError } =
  await import('@/lib/organizations/errors');
const {
  MotirAiApiBalancePurchaseRefusedError,
  MotirAiBadRequestError,
  MotirAiConfigError,
  MotirAiUnavailableError,
} = await import('@/lib/ai/errors');
const {
  GatewaySelfServeKeyConfigError,
  GatewaySelfServeKeyInvalidInputError,
  GatewaySelfServeKeyRefusedError,
  GatewaySelfServeKeyUnavailableError,
} = await import('@/lib/gateway/errors');
const E = await import('@/lib/selfServeApi/errors');

const NOW = new Date('2026-12-17T12:00:00.000Z');
const DAY = 86_400_000;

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

function key(over: Record<string, unknown> = {}) {
  return {
    keyId: 7,
    name: 'ci',
    prefix: 'sk-abc',
    status: 'active',
    createdAt: new Date(NOW.getTime() - 10 * DAY),
    lastUsedAt: null,
    expiresAt: null,
    quotaUsd: null,
    models: null,
    ...over,
  };
}

function usage(over: Partial<RawSelfServeUsage> = {}): RawSelfServeUsage {
  return {
    coreOrganizationId: 'o',
    from: 'f',
    to: 't',
    bucket: 'day',
    buckets: [],
    totals: { costMicroUsd: 0, tokens: 0, calls: 0 },
    ...over,
  };
}

const f = (costMicroUsd: number) => ({ costMicroUsd, tokens: costMicroUsd, calls: 1 });

let ctx: Awaited<ReturnType<typeof makeOrg>>;
let actor: { actorUserId: string; organizationId: string };

beforeEach(async () => {
  await truncateAuthTables();
  for (const m of [
    getSelfServeBalance,
    getSelfServeUsage,
    listApiBalancePurchases,
    startApiBalancePurchase,
    listPublicSelfServePrices,
    mintSelfServeKey,
    listSelfServeKeys,
    revokeSelfServeKey,
  ])
    m.mockReset();
  ctx = await makeOrg();
  actor = { actorUserId: ctx.owner.id, organizationId: ctx.organizationId };
});

afterAll(async () => {
  await db.$disconnect();
});

describe('access gate', () => {
  const calls: Array<[string, (a: typeof actor) => Promise<unknown>]> = [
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

  it.each(calls)('%s: a non-member gets not-found and nothing is called', async (_n, run) => {
    await expect(run({ ...actor, actorUserId: ctx.outsider.id })).rejects.toBeInstanceOf(
      OrganizationNotFoundError,
    );
    expect(getSelfServeBalance).not.toHaveBeenCalled();
    expect(mintSelfServeKey).not.toHaveBeenCalled();
    expect(listSelfServeKeys).not.toHaveBeenCalled();
  });

  it.each(calls)('%s: a plain member is forbidden', async (_n, run) => {
    await expect(run({ ...actor, actorUserId: ctx.member.id })).rejects.toBeInstanceOf(
      E.SelfServeApiForbiddenError,
    );
    expect(mintSelfServeKey).not.toHaveBeenCalled();
    expect(startApiBalancePurchase).not.toHaveBeenCalled();
  });

  it.each(calls)('%s: a suspended organization is refused', async (_n, run) => {
    await adminDb.organization.update({
      where: { id: ctx.organizationId },
      data: { suspendedAt: NOW, suspendedReason: 'fraud' },
    });
    await expect(run(actor)).rejects.toBeInstanceOf(OrganizationSuspendedError);
    expect(mintSelfServeKey).not.toHaveBeenCalled();
    expect(startApiBalancePurchase).not.toHaveBeenCalled();
    expect(revokeSelfServeKey).not.toHaveBeenCalled();
  });

  it('a missing organization row is not-found', async () => {
    await expect(
      svc.getBalance({ actorUserId: ctx.owner.id, organizationId: 'nope' }),
    ).rejects.toBeInstanceOf(OrganizationNotFoundError);
  });

  it('isolation: an owner of org A cannot read org B', async () => {
    const other = await makeOrg();
    await expect(
      svc.getBalance({ actorUserId: ctx.owner.id, organizationId: other.organizationId }),
    ).rejects.toBeInstanceOf(OrganizationNotFoundError);
    expect(getSelfServeBalance).not.toHaveBeenCalled();
  });
});

describe('balance, purchases, fee preview, models', () => {
  it('getBalance returns the figure exactly, including zero', async () => {
    getSelfServeBalance.mockResolvedValue({ apiBalanceMicroUsd: 0 });
    expect(await svc.getBalance(actor)).toEqual({
      organizationId: ctx.organizationId,
      apiBalanceMicroUsd: 0,
    });
    expect(getSelfServeBalance).toHaveBeenCalledWith(ctx.organizationId);
  });

  it('previewFee follows the fee rule without any access check', () => {
    expect(svc.previewFee(500)).toMatchObject({ ok: true, feeCents: 80, totalCents: 580 });
    expect(svc.previewFee(1455)).toMatchObject({ ok: true, feeCents: 80, totalCents: 1535 });
    expect(svc.previewFee(1500)).toMatchObject({ ok: true, feeCents: 83, totalCents: 1583 });
    expect(svc.previewFee(10000)).toMatchObject({ ok: true, feeCents: 550, totalCents: 10550 });
    expect(svc.previewFee(499)).toEqual({ ok: false, reason: 'below_minimum' });
    expect(svc.previewFee(99_999_999)).toEqual({ ok: false, reason: 'above_maximum' });
  });

  it('listPurchases forwards limit and cursor', async () => {
    const row = {
      id: 'p1',
      amountCents: 500,
      feeCents: 80,
      totalCents: 580,
      status: 'paid',
      createdAt: 'a',
      paidAt: 'b',
    };
    listApiBalancePurchases.mockResolvedValue({ purchases: [row], nextCursor: 'n' });
    const out = await svc.listPurchases({ ...actor, limit: 5, cursor: 'c' });
    expect(out).toEqual({ purchases: [row], nextCursor: 'n' });
    expect(listApiBalancePurchases).toHaveBeenCalledWith({
      coreOrganizationId: ctx.organizationId,
      limit: 5,
      cursor: 'c',
    });
  });

  it('startPurchase refuses amounts and blank urls before calling motir-ai', async () => {
    const base = { ...actor, successUrl: 'https://s', cancelUrl: 'https://c' };
    await expect(svc.startPurchase({ ...base, amountCents: 499 })).rejects.toMatchObject({
      reason: 'below_minimum',
      minimumCents: 500,
    });
    await expect(svc.startPurchase({ ...base, amountCents: 99_999_999 })).rejects.toMatchObject({
      reason: 'above_maximum',
    });
    await expect(
      svc.startPurchase({ ...base, amountCents: 500, successUrl: ' ' }),
    ).rejects.toMatchObject({ field: 'successUrl' });
    await expect(
      svc.startPurchase({ ...base, amountCents: 500, cancelUrl: '' }),
    ).rejects.toMatchObject({ field: 'cancelUrl' });
    expect(startApiBalancePurchase).not.toHaveBeenCalled();
  });

  it('startPurchase forwards the request and the idempotency key', async () => {
    startApiBalancePurchase.mockResolvedValue({ url: 'https://checkout' });
    const base = { ...actor, amountCents: 1500, successUrl: 'https://s', cancelUrl: 'https://c' };
    expect(await svc.startPurchase(base)).toEqual({ url: 'https://checkout' });
    expect(startApiBalancePurchase).toHaveBeenLastCalledWith({
      coreOrganizationId: ctx.organizationId,
      amountCents: 1500,
      successUrl: 'https://s',
      cancelUrl: 'https://c',
    });
    await svc.startPurchase({ ...base, idempotencyKey: 'k1' });
    expect(startApiBalancePurchase).toHaveBeenLastCalledWith(
      expect.objectContaining({ idempotencyKey: 'k1' }),
    );
  });

  it('maps every motir-ai failure to one typed error', async () => {
    const base = { ...actor, amountCents: 500, successUrl: 'https://s', cancelUrl: 'https://c' };
    startApiBalancePurchase.mockRejectedValueOnce(
      new MotirAiApiBalancePurchaseRefusedError('org_closing', 'closing'),
    );
    await expect(svc.startPurchase(base)).rejects.toMatchObject({ reason: 'org_closing' });
    startApiBalancePurchase.mockRejectedValueOnce(new MotirAiBadRequestError('bad'));
    await expect(svc.startPurchase(base)).rejects.toBeInstanceOf(E.SelfServeApiInvalidInputError);
    getSelfServeBalance.mockRejectedValueOnce(new MotirAiConfigError('no url'));
    await expect(svc.getBalance(actor)).rejects.toMatchObject({
      part: 'motir_ai',
      kind: 'not_configured',
    });
    getSelfServeBalance.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    await expect(svc.getBalance(actor)).rejects.toMatchObject({
      part: 'motir_ai',
      kind: 'unreachable',
    });
    getSelfServeBalance.mockRejectedValueOnce('plain');
    await expect(svc.getBalance(actor)).rejects.toMatchObject({
      message: expect.stringContaining('plain'),
    });
  });

  it('listModels returns the price list models and maps a failure', async () => {
    listPublicSelfServePrices.mockResolvedValueOnce({
      version: 1,
      currency: 'USD',
      models: [{ model: 'm', unit: 'token' }],
    });
    expect(await svc.listModels(actor)).toEqual({
      currency: 'USD',
      models: [{ model: 'm', unit: 'token' }],
    });
    listPublicSelfServePrices.mockRejectedValueOnce(new MotirAiUnavailableError('x'));
    await expect(svc.listModels(actor)).rejects.toBeInstanceOf(E.SelfServeApiUnavailableError);
  });
});

describe('mintKey', () => {
  const minted = {
    key: 'sk-secret',
    keyId: 9,
    prefix: 'sk-sec',
    coreOrganizationId: 'o',
    name: 'ci',
    expiresAt: new Date(NOW.getTime() + DAY),
    quotaUsd: 12.5,
    models: ['m1'],
    lane: 'selfserve',
  };

  it('mints for the settled organization and returns the secret once', async () => {
    mintSelfServeKey.mockResolvedValue(minted);
    const out = await svc.mintKey(
      { ...actor, name: 'ci', expiresAt: minted.expiresAt, quotaUsd: 12.5, models: ['m1'] },
      NOW,
    );
    expect(out).toEqual({
      secret: 'sk-secret',
      keyId: 9,
      prefix: 'sk-sec',
      name: 'ci',
      expiresAt: minted.expiresAt.toISOString(),
      quotaMicroUsd: 12_500_000,
      models: ['m1'],
    });
    expect(mintSelfServeKey).toHaveBeenCalledWith({
      coreOrganizationId: ctx.organizationId,
      name: 'ci',
      expiresAt: minted.expiresAt,
      quotaUsd: 12.5,
      models: ['m1'],
    });
  });

  it('a never-expiring, unlimited key maps nulls', async () => {
    mintSelfServeKey.mockResolvedValue({
      ...minted,
      expiresAt: null,
      quotaUsd: null,
      models: null,
    });
    const out = await svc.mintKey({ ...actor, name: 'ci' });
    expect(out).toMatchObject({ expiresAt: null, quotaMicroUsd: null, models: null });
  });

  it('refuses a bad name, a past expiry and bad limits without calling the gateway', async () => {
    await expect(svc.mintKey({ ...actor, name: '  ' }, NOW)).rejects.toMatchObject({
      field: 'name',
    });
    await expect(svc.mintKey({ ...actor, name: 'x'.repeat(31) }, NOW)).rejects.toMatchObject({
      field: 'name',
    });
    await expect(
      svc.mintKey({ ...actor, name: 'ok', expiresAt: new Date(NOW.getTime() - 1) }, NOW),
    ).rejects.toMatchObject({ field: 'expiresAt' });
    await expect(svc.mintKey({ ...actor, name: 'ok', quotaUsd: -1 }, NOW)).rejects.toBeInstanceOf(
      E.SelfServeApiInvalidInputError,
    );
    await expect(
      svc.mintKey({ ...actor, name: 'ok', quotaUsd: 1.0000001 }, NOW),
    ).rejects.toBeInstanceOf(E.SelfServeApiInvalidInputError);
    expect(mintSelfServeKey).not.toHaveBeenCalled();
  });

  it('maps every gateway failure', async () => {
    mintSelfServeKey.mockRejectedValueOnce(
      new GatewaySelfServeKeyRefusedError(503, 'closed', 'no'),
    );
    await expect(svc.mintKey({ ...actor, name: 'ok' })).rejects.toMatchObject({
      gatewayCode: 'closed',
      status: 503,
    });
    mintSelfServeKey.mockRejectedValueOnce(new GatewaySelfServeKeyInvalidInputError('bad'));
    await expect(svc.mintKey({ ...actor, name: 'ok' })).rejects.toBeInstanceOf(
      E.SelfServeApiInvalidInputError,
    );
    mintSelfServeKey.mockRejectedValueOnce(new GatewaySelfServeKeyConfigError('x'));
    await expect(svc.mintKey({ ...actor, name: 'ok' })).rejects.toMatchObject({
      part: 'gateway',
      kind: 'not_configured',
    });
    mintSelfServeKey.mockRejectedValueOnce(new GatewaySelfServeKeyUnavailableError('x'));
    await expect(svc.mintKey({ ...actor, name: 'ok' })).rejects.toMatchObject({
      part: 'gateway',
      kind: 'unreachable',
    });
  });
});

describe('listKeys', () => {
  it('an empty list reads no usage', async () => {
    listSelfServeKeys.mockResolvedValue({ coreOrganizationId: 'o', keys: [] });
    expect(await svc.listKeys(actor, NOW)).toEqual({ keys: [], spendUnavailable: false });
    expect(getSelfServeUsage).not.toHaveBeenCalled();
  });

  it('stitches lifetime and 30-day spend, slicing a span over 366 days', async () => {
    const created = new Date(NOW.getTime() - 800 * DAY);
    listSelfServeKeys.mockResolvedValue({
      coreOrganizationId: 'o',
      keys: [
        key({ keyId: 7, createdAt: created, quotaUsd: 5 }),
        key({ keyId: 8, createdAt: null }),
      ],
    });
    getSelfServeUsage.mockImplementation(async (q: { from: string; to: string }) => {
      const days = (Date.parse(q.to) - Date.parse(q.from)) / DAY;
      if (days === 30) {
        return usage({
          buckets: [
            { start: 's', ...f(40), keys: [{ selfServeKeyId: '7', ...f(40), models: [] }] },
          ],
        });
      }
      return usage({
        buckets: [
          { start: 's', ...f(100), keys: [{ selfServeKeyId: '7', ...f(100), models: [] }] },
        ],
      });
    });
    const out = await svc.listKeys(actor, NOW);
    // 800 days → 3 lifetime slices (366 + 366 + 68) plus the 30-day read.
    expect(getSelfServeUsage).toHaveBeenCalledTimes(4);
    expect(out.spendUnavailable).toBe(false);
    expect(out.keys[0]).toMatchObject({
      keyId: 7,
      quotaMicroUsd: 5_000_000,
      quotaUsedMicroUsd: 300,
      spendLast30DaysMicroUsd: 40,
      createdAt: created.toISOString(),
      lastUsedAt: null,
    });
    expect(out.keys[1]).toMatchObject({ quotaUsedMicroUsd: 0, createdAt: null });
  });

  it('a usage failure leaves null spend, never zero', async () => {
    listSelfServeKeys.mockResolvedValue({ coreOrganizationId: 'o', keys: [key()] });
    getSelfServeUsage.mockRejectedValue(new MotirAiUnavailableError('down'));
    const out = await svc.listKeys(actor, NOW);
    expect(out.spendUnavailable).toBe(true);
    expect(out.keys[0]).toMatchObject({ quotaUsedMicroUsd: null, spendLast30DaysMicroUsd: null });
  });

  it('a gateway list failure is thrown', async () => {
    listSelfServeKeys.mockRejectedValue(new GatewaySelfServeKeyUnavailableError('down'));
    await expect(svc.listKeys(actor, NOW)).rejects.toBeInstanceOf(E.SelfServeApiUnavailableError);
  });
});

describe('revokeKey', () => {
  it('revokes a listed active key', async () => {
    listSelfServeKeys.mockResolvedValue({ coreOrganizationId: 'o', keys: [key()] });
    revokeSelfServeKey.mockResolvedValue({});
    expect(await svc.revokeKey({ ...actor, keyId: 7 })).toEqual({ keyId: 7, revoked: true });
    expect(revokeSelfServeKey).toHaveBeenCalledWith(7);
  });

  it('refuses an id the organization does not hold, without a revoke', async () => {
    listSelfServeKeys.mockResolvedValue({ coreOrganizationId: 'o', keys: [key()] });
    await expect(svc.revokeKey({ ...actor, keyId: 99 })).rejects.toBeInstanceOf(
      E.SelfServeApiKeyNotInOrgError,
    );
    expect(revokeSelfServeKey).not.toHaveBeenCalled();
  });

  it('an already-revoked key is a no-op success', async () => {
    listSelfServeKeys.mockResolvedValue({
      coreOrganizationId: 'o',
      keys: [key({ status: 'revoked' })],
    });
    expect(await svc.revokeKey({ ...actor, keyId: 7 })).toEqual({ keyId: 7, revoked: false });
    expect(revokeSelfServeKey).not.toHaveBeenCalled();
  });

  it('maps a gateway refusal on revoke', async () => {
    listSelfServeKeys.mockResolvedValue({ coreOrganizationId: 'o', keys: [key()] });
    revokeSelfServeKey.mockRejectedValue(new GatewaySelfServeKeyRefusedError(503, 'c', 'm'));
    await expect(svc.revokeKey({ ...actor, keyId: 7 })).rejects.toBeInstanceOf(
      E.SelfServeApiKeyRefusedError,
    );
  });
});

describe('getUsage', () => {
  const from = new Date(NOW.getTime() - 7 * DAY);
  const row = usage({
    from: from.toISOString(),
    to: NOW.toISOString(),
    totals: f(150),
    buckets: [
      {
        start: 's',
        ...f(150),
        keys: [
          { selfServeKeyId: '7', ...f(100), models: [{ model: 'a', ...f(100) }] },
          { selfServeKeyId: '1', ...f(50), models: [{ model: 'b', ...f(50) }] },
        ],
      },
    ],
  });

  it('joins rows to the key list, keeps motir-ai totals and answers a gone key as revoked', async () => {
    getSelfServeUsage.mockResolvedValue(row);
    listSelfServeKeys.mockResolvedValue({ coreOrganizationId: 'o', keys: [key()] });
    const out = await svc.getUsage({ ...actor, from, to: NOW, bucket: 'day' });
    expect(out.totals).toEqual(f(150));
    expect(out.models.map((m) => m.model)).toEqual(['a', 'b']);
    expect(out.keys).toEqual([
      expect.objectContaining({ selfServeKeyId: '1', name: null, prefix: null, status: 'revoked' }),
      expect.objectContaining({
        selfServeKeyId: '7',
        name: 'ci',
        prefix: 'sk-abc',
        status: 'active',
      }),
    ]);
    expect(out.keys[1]?.models).toEqual([{ model: 'a', ...f(100) }]);
  });

  it('survives a key-list failure and an empty answer', async () => {
    getSelfServeUsage.mockResolvedValue(row);
    listSelfServeKeys.mockRejectedValue(new Error('down'));
    const out = await svc.getUsage({ ...actor, from, to: NOW, bucket: 'day' });
    expect(out.keys).toHaveLength(2);
    getSelfServeUsage.mockResolvedValue({ ...usage(), totals: undefined });
    const empty = await svc.getUsage({ ...actor, from, to: NOW, bucket: 'day' });
    expect(empty).toMatchObject({ keys: [], models: [], totals: { costMicroUsd: 0 } });
  });

  it('refuses a bad window without a read', async () => {
    await expect(
      svc.getUsage({ ...actor, from: NOW, to: from, bucket: 'day' }),
    ).rejects.toMatchObject({ field: 'window' });
    await expect(
      svc.getUsage({ ...actor, from: new Date(NOW.getTime() - 40 * DAY), to: NOW, bucket: 'hour' }),
    ).rejects.toBeInstanceOf(E.SelfServeApiInvalidInputError);
    expect(getSelfServeUsage).not.toHaveBeenCalled();
  });

  it('refuses an invalid date and orders several models by name', async () => {
    await expect(
      svc.getUsage({ ...actor, from: new Date('x'), to: NOW, bucket: 'day' }),
    ).rejects.toMatchObject({ field: 'window' });
    getSelfServeUsage.mockResolvedValue(
      usage({
        totals: f(3),
        buckets: [
          {
            start: 's',
            ...f(3),
            keys: [
              {
                selfServeKeyId: '7',
                ...f(3),
                models: [
                  { model: 'z', ...f(1) },
                  { model: 'a', ...f(1) },
                  { model: 'm', ...f(1) },
                ],
              },
            ],
          },
        ],
      }),
    );
    listSelfServeKeys.mockResolvedValue({ coreOrganizationId: 'o', keys: [key()] });
    const out = await svc.getUsage({ ...actor, from, to: NOW, bucket: 'day' });
    expect(out.keys[0]?.models.map((m) => m.model)).toEqual(['a', 'm', 'z']);
    expect(out.models.map((m) => m.model)).toEqual(['a', 'm', 'z']);
  });

  it('maps a motir-ai failure', async () => {
    getSelfServeUsage.mockRejectedValue(new MotirAiUnavailableError('down'));
    await expect(svc.getUsage({ ...actor, from, to: NOW, bucket: 'day' })).rejects.toBeInstanceOf(
      E.SelfServeApiUnavailableError,
    );
  });
});

describe('actor helper', () => {
  it('copies only the actor fields', () => {
    expect(svc.actor({ ...actor, name: 'x' } as never)).toEqual(actor);
  });
});
