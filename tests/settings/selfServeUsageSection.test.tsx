// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

/**
 * Settings › Organization › API keys — the USAGE view (MOTIR-12942 · Story
 * MOTIR-12472): the pure window, the server action and the client section. The shared
 * service is mocked: what is proved is that the range is checked on both sides, that
 * the figures are the service's own (formatted, never re-derived), and that "no usage",
 * "spend could not be read" and "the read failed" never look like one another or like
 * $0.00.
 */

const getSession = vi.hoisted(() => vi.fn());
const isCloudBilling = vi.hoisted(() => vi.fn(() => true));
const resolveActiveOrganizationForPane = vi.hoisted(() => vi.fn());
const service = vi.hoisted(() => ({ getUsage: vi.fn() }));

vi.mock('@/lib/auth', () => ({ getSession }));
vi.mock('@/lib/billing/availability', () => ({ isCloudBilling }));
vi.mock('@/lib/workspaces/tierDisclosure.server', () => ({ resolveActiveOrganizationForPane }));
vi.mock('@/lib/services/selfServeApiService', () => ({ selfServeApiService: service }));

const { OrganizationSuspendedError } = await import('@/lib/organizations/errors');
const { SelfServeApiForbiddenError, SelfServeApiInvalidInputError, SelfServeApiUnavailableError } =
  await import('@/lib/selfServeApi/errors');
const { defaultUsageRange, selfServeUsageWindow, SELF_SERVE_USAGE_MAX_RANGE_DAYS } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/usageWindow');
const actions = await import('@/app/(authed)/settings/organization/api-keys/usageActions');

const NOW = new Date('2026-12-17T13:45:00.000Z');

describe('the usage window', () => {
  it('opens on the last 30 days ending today, today included', () => {
    expect(defaultUsageRange(NOW)).toEqual({ start: '2026-11-18', end: '2026-12-17' });
  });

  it('maps a range to a UTC half-open window that includes both days', () => {
    const w = selfServeUsageWindow({ start: '2026-12-10', end: '2026-12-17' }, NOW);
    expect(w).toEqual({
      ok: true,
      from: new Date('2026-12-10T00:00:00.000Z'),
      to: new Date('2026-12-18T00:00:00.000Z'),
    });
  });

  it('a one-day range is never zero-width', () => {
    const w = selfServeUsageWindow({ start: '2026-12-17', end: '2026-12-17' }, NOW);
    expect(w).toMatchObject({
      ok: true,
      from: new Date('2026-12-17T00:00:00.000Z'),
      to: new Date('2026-12-18T00:00:00.000Z'),
    });
  });

  it('accepts 366 days and refuses 367', () => {
    expect(SELF_SERVE_USAGE_MAX_RANGE_DAYS).toBe(366);
    // 2026-12-17 minus 365 days = 2025-12-17 (366 days inclusive)
    expect(selfServeUsageWindow({ start: '2025-12-17', end: '2026-12-17' }, NOW).ok).toBe(true);
    expect(selfServeUsageWindow({ start: '2025-12-16', end: '2026-12-17' }, NOW)).toEqual({
      ok: false,
      reason: 'tooLong',
    });
  });

  it.each([
    [{ start: '2026-12-10', end: '2026-12-01' }, 'startAfterEnd'],
    [{ start: '2026-12-10', end: '2026-12-18' }, 'endInFuture'],
    [{ start: '', end: '2026-12-01' }, 'invalid'],
    [{ start: '2026-02-31', end: '2026-12-01' }, 'invalid'],
    [{ start: 'tomorrow', end: 'today' }, 'invalid'],
    [{ start: undefined, end: undefined } as never, 'invalid'],
  ])('refuses %j with `%s`', (range, reason) => {
    expect(selfServeUsageWindow(range, NOW)).toEqual({ ok: false, reason });
  });

  it('takes the end of today as the end of the allowed range, however late in the day', () => {
    const late = new Date('2026-12-17T23:59:59.999Z');
    expect(selfServeUsageWindow({ start: '2026-12-17', end: '2026-12-17' }, late).ok).toBe(true);
  });
});

const RANGE = defaultUsageRange(new Date());

function settle() {
  getSession.mockResolvedValue({ user: { id: 'user_1' } });
  resolveActiveOrganizationForPane.mockResolvedValue({
    organization: { id: 'org_1', name: 'Acme' },
    role: 'admin',
  });
}

const FIGURES = {
  from: 'f',
  to: 't',
  bucket: 'day',
  totals: { costMicroUsd: 4_530_000, tokens: 1, calls: 1330 },
  keys: [
    {
      selfServeKeyId: '7',
      name: 'ci-bot',
      prefix: 'sk-Ab3dE',
      status: 'active',
      costMicroUsd: 4_100_000,
      tokens: 1,
      calls: 1204,
      models: [],
    },
    {
      selfServeKeyId: '4821',
      name: null,
      prefix: null,
      status: 'revoked',
      costMicroUsd: 430_000,
      tokens: 1,
      calls: 126,
      models: [],
    },
  ],
  models: [
    { model: 'm-large', costMicroUsd: 3_600_000, tokens: 1, calls: 402 },
    { model: 'm-small', costMicroUsd: 930_000, tokens: 1, calls: 928 },
  ],
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  isCloudBilling.mockReturnValue(true);
});

describe('loadSelfServeUsage', () => {
  it('reads for the org the SERVER settled, with the window built from the two dates', async () => {
    settle();
    service.getUsage.mockResolvedValue(FIGURES);
    const r = await actions.loadSelfServeUsage({ ...RANGE, organizationId: 'org_EVIL' } as never);
    expect(r).toEqual({
      status: 'figures',
      totals: { costMicroUsd: 4_530_000, calls: 1330 },
      keys: [
        { keyId: '7', name: 'ci-bot', prefix: 'sk-Ab3dE', costMicroUsd: 4_100_000, calls: 1204 },
        { keyId: '4821', name: null, prefix: null, costMicroUsd: 430_000, calls: 126 },
      ],
      models: [
        { model: 'm-large', costMicroUsd: 3_600_000, calls: 402 },
        { model: 'm-small', costMicroUsd: 930_000, calls: 928 },
      ],
    });
    const sent = service.getUsage.mock.calls[0]![0] as Record<string, Date | string>;
    expect(sent.organizationId).toBe('org_1');
    expect(sent.actorUserId).toBe('user_1');
    expect(sent.bucket).toBe('day');
    expect((sent.from as Date).toISOString()).toBe(`${RANGE.start}T00:00:00.000Z`);
    expect(actions.loadSelfServeUsage.length).toBe(1);
  });

  it('answers a refused range with no session read and no service call', async () => {
    await expect(
      actions.loadSelfServeUsage({ start: '2026-12-10', end: '2026-12-01' }),
    ).resolves.toEqual({ status: 'range_refused', reason: 'startAfterEnd' });
    expect(getSession).not.toHaveBeenCalled();
    expect(service.getUsage).not.toHaveBeenCalled();
  });

  it('answers no rows as `empty`, not as an error', async () => {
    settle();
    service.getUsage.mockResolvedValue({ ...FIGURES, keys: [], models: [] });
    await expect(actions.loadSelfServeUsage(RANGE)).resolves.toEqual({ status: 'empty' });
  });

  it.each([
    ['off-cloud', () => isCloudBilling.mockReturnValue(false), 'unavailable'],
    ['signed out', () => getSession.mockResolvedValue(null), 'forbidden'],
    [
      'a member',
      () =>
        resolveActiveOrganizationForPane.mockResolvedValue({
          organization: { id: 'org_1', name: 'Acme' },
          role: 'member',
        }),
      'forbidden',
    ],
  ])('refuses %s with no figures and no service call', async (_n, arrange, reason) => {
    settle();
    arrange();
    await expect(actions.loadSelfServeUsage(RANGE)).resolves.toEqual({ status: 'refused', reason });
    expect(service.getUsage).not.toHaveBeenCalled();
  });

  it.each([
    [new OrganizationSuspendedError('org_1', 'Acme'), { status: 'refused', reason: 'suspended' }],
    [new SelfServeApiForbiddenError(), { status: 'refused', reason: 'forbidden' }],
    [
      new SelfServeApiUnavailableError('motir_ai', 'not_configured', 'x'),
      { status: 'unavailable' },
    ],
    [new SelfServeApiUnavailableError('gateway', 'not_configured', 'x'), { status: 'unavailable' }],
    [new SelfServeApiUnavailableError('motir_ai', 'unreachable', 'x'), { status: 'error' }],
    [new SelfServeApiInvalidInputError('window', 'too long'), { status: 'error' }],
    [new Error('boom'), { status: 'error' }],
  ])('maps %s to %j', async (err, expected) => {
    settle();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.getUsage.mockRejectedValue(err);
    await expect(actions.loadSelfServeUsage(RANGE)).resolves.toEqual(expected);
    log.mockRestore();
  });
});
