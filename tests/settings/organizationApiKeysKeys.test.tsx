// @vitest-environment happy-dom
import { isValidElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import type { SelfServeKeyDTO } from '@/lib/dto/selfServeApi';

/**
 * Settings › Organization › API keys — the KEYS section (MOTIR-12941 · Story
 * MOTIR-12472): the two server actions, the server-rendered section and list, and
 * the three client islands (mint form, once-only secret, revoke dialog). The
 * shared service is mocked: its rules (billing right, suspension, the gateway) are
 * its own to prove; this file proves what the person sees, what is never kept or
 * called, and that no org id is ever read from the browser.
 */

const getSession = vi.hoisted(() => vi.fn());
const isCloudBilling = vi.hoisted(() => vi.fn(() => true));
const resolveActiveOrganizationForPane = vi.hoisted(() => vi.fn());
const service = vi.hoisted(() => ({
  listKeys: vi.fn(),
  listModels: vi.fn(),
  mintKey: vi.fn(),
  revokeKey: vi.fn(),
}));
const refresh = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth', () => ({ getSession }));
vi.mock('@/lib/billing/availability', () => ({ isCloudBilling }));
vi.mock('@/lib/workspaces/tierDisclosure.server', () => ({ resolveActiveOrganizationForPane }));
vi.mock('@/lib/services/selfServeApiService', () => ({ selfServeApiService: service }));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const messages = (await import('@/messages/en.json')).default;
  return {
    getTranslations: async (namespace: string) =>
      createTranslator({ locale: 'en', messages, namespace } as never),
    getLocale: async () => 'en',
  };
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, replace: vi.fn() }),
  usePathname: () => '/settings/organization/api-keys',
  useSearchParams: () => new URLSearchParams(''),
}));

const { OrganizationSuspendedError } = await import('@/lib/organizations/errors');
const {
  SelfServeApiForbiddenError,
  SelfServeApiInvalidInputError,
  SelfServeApiKeyNotInOrgError,
  SelfServeApiKeyRefusedError,
  SelfServeApiUnavailableError,
} = await import('@/lib/selfServeApi/errors');
const actions = await import('@/app/(authed)/settings/organization/api-keys/keysActions');
const { KeysSection } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/keys/KeysSection');

const SESSION = { user: { id: 'user_1' } };
const ADMIN = { organization: { id: 'org_1', name: 'Acme' }, role: 'admin' };
const MEMBER = { organization: { id: 'org_1', name: 'Acme' }, role: 'member' };

function key(over: Partial<SelfServeKeyDTO> = {}): SelfServeKeyDTO {
  return {
    keyId: 7,
    name: 'ci-bot',
    prefix: 'sk-ab12',
    status: 'active',
    createdAt: '2026-12-01T10:00:00.000Z',
    lastUsedAt: null,
    expiresAt: null,
    models: null,
    quotaMicroUsd: 50_000_000,
    quotaUsedMicroUsd: 12_400_000,
    spendLast30DaysMicroUsd: 3_100_000,
    ...over,
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  isCloudBilling.mockReturnValue(true);
  getSession.mockResolvedValue(SESSION);
  resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
});

function settle() {
  getSession.mockResolvedValue(SESSION);
  resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
}

describe('mintSelfServeKeyAction', () => {
  it('mints for the org the SERVER settled, taking only the form’s four fields', async () => {
    settle();
    service.mintKey.mockResolvedValue({
      secret: 'sk-secret-1',
      keyId: 9,
      prefix: 'sk-ab12',
      name: 'ci-bot',
    });
    const input = {
      name: 'ci-bot',
      expiresOn: '2027-01-31',
      quotaUsd: 5,
      models: ['m1'],
      organizationId: 'org_EVIL',
      projectId: 'p_EVIL',
    };
    await expect(actions.mintSelfServeKeyAction(input)).resolves.toEqual({
      ok: true,
      secret: 'sk-secret-1',
      keyId: 9,
      prefix: 'sk-ab12',
      name: 'ci-bot',
    });
    const sent = service.mintKey.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).toEqual({
      organizationId: 'org_1',
      actorUserId: 'user_1',
      name: 'ci-bot',
      expiresAt: new Date('2027-01-31T23:59:59.999Z'),
      quotaUsd: 5,
      models: ['m1'],
    });
  });

  it('sends no expiry, quota or models when they are left empty', async () => {
    settle();
    service.mintKey.mockResolvedValue({ secret: 's', keyId: 1, prefix: 'p', name: 'n' });
    await actions.mintSelfServeKeyAction({ name: 'n', models: [] });
    expect(service.mintKey.mock.calls[0]![0]).toMatchObject({
      expiresAt: null,
      quotaUsd: null,
      models: null,
    });
  });

  it('refuses a date that is not a real day, before calling the service', async () => {
    settle();
    await expect(
      actions.mintSelfServeKeyAction({ name: 'n', expiresOn: '2027-02-31' }),
    ).resolves.toEqual({ ok: false, code: 'invalid', field: 'expiresAt' });
    await expect(
      actions.mintSelfServeKeyAction({ name: 'n', expiresOn: 'tomorrow' }),
    ).resolves.toEqual({ ok: false, code: 'invalid', field: 'expiresAt' });
    expect(service.mintKey).not.toHaveBeenCalled();
  });

  it.each([
    ['off-cloud', () => isCloudBilling.mockReturnValue(false), 'unavailable'],
    ['signed out', () => getSession.mockResolvedValue(null), 'forbidden'],
    ['a member', () => resolveActiveOrganizationForPane.mockResolvedValue(MEMBER), 'forbidden'],
  ])('refuses %s before touching the service', async (_n, arrange, code) => {
    settle();
    arrange();
    await expect(actions.mintSelfServeKeyAction({ name: 'n' })).resolves.toEqual({
      ok: false,
      code,
    });
    await expect(actions.revokeSelfServeKeyAction(1)).resolves.toEqual({ ok: false, code });
    expect(service.mintKey).not.toHaveBeenCalled();
    expect(service.revokeKey).not.toHaveBeenCalled();
  });

  it('words the gateway’s cap refusal with its own code and message, and no secret', async () => {
    settle();
    service.mintKey.mockRejectedValue(
      new SelfServeApiKeyRefusedError('selfserve_key_cap_reached', 'cap of 10 reached', 409),
    );
    await expect(actions.mintSelfServeKeyAction({ name: 'n' })).resolves.toEqual({
      ok: false,
      code: 'cap_reached',
      reason: { code: 'selfserve_key_cap_reached', message: 'cap of 10 reached' },
    });
  });

  it.each([
    [new OrganizationSuspendedError('org_1', 'Acme'), { ok: false, code: 'suspended' }],
    [new SelfServeApiForbiddenError(), { ok: false, code: 'forbidden' }],
    [
      new SelfServeApiUnavailableError('gateway', 'not_configured', 'no secret'),
      { ok: false, code: 'not_available' },
    ],
    [
      new SelfServeApiUnavailableError('gateway', 'unreachable', 'down'),
      { ok: false, code: 'unavailable' },
    ],
    [
      new SelfServeApiInvalidInputError('name', 'too long'),
      { ok: false, code: 'invalid', field: 'name' },
    ],
    [
      new SelfServeApiInvalidInputError('weird', 'x'),
      { ok: false, code: 'invalid', field: 'request' },
    ],
    [new SelfServeApiKeyRefusedError('bad', 'other', 400), { ok: false, code: 'failed' }],
    [new Error('boom sk-leak'), { ok: false, code: 'failed' }],
  ])('maps %s to a code, logging the class only', async (err, expected) => {
    settle();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.mintKey.mockRejectedValue(err);
    await expect(actions.mintSelfServeKeyAction({ name: 'n' })).resolves.toEqual(expected);
    expect(JSON.stringify(log.mock.calls)).not.toContain('sk-leak');
    log.mockRestore();
  });
});

describe('revokeSelfServeKeyAction', () => {
  it('revokes by key id for the settled org', async () => {
    settle();
    service.revokeKey.mockResolvedValue({ keyId: 7, revoked: true });
    await expect(actions.revokeSelfServeKeyAction(7)).resolves.toEqual({ ok: true, revoked: true });
    expect(service.revokeKey).toHaveBeenCalledWith({
      organizationId: 'org_1',
      actorUserId: 'user_1',
      keyId: 7,
    });
  });

  it('refuses an id that is not an integer without calling the service', async () => {
    settle();
    await expect(actions.revokeSelfServeKeyAction(1.5)).resolves.toEqual({
      ok: false,
      code: 'not_found',
    });
    expect(service.revokeKey).not.toHaveBeenCalled();
  });

  it.each([
    [new SelfServeApiKeyNotInOrgError(9), 'not_found'],
    [new OrganizationSuspendedError('org_1', 'Acme'), 'suspended'],
    [new SelfServeApiForbiddenError(), 'forbidden'],
    [new SelfServeApiUnavailableError('gateway', 'not_configured', 'x'), 'not_available'],
    [new Error('boom'), 'failed'],
  ])('maps %s to `%s`', async (err, code) => {
    settle();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.revokeKey.mockRejectedValue(err);
    await expect(actions.revokeSelfServeKeyAction(7)).resolves.toEqual({ ok: false, code });
    log.mockRestore();
  });

  it('declares no organization parameter', () => {
    expect(actions.revokeSelfServeKeyAction.length).toBe(1);
    expect(actions.mintSelfServeKeyAction.length).toBe(1);
  });
});

/** Resolve the async server components in a tree into plain elements RTL can render. */
async function resolveAsync(node: unknown): Promise<ReactElement> {
  if (!isValidElement(node)) return node as ReactElement;
  const el = node as ReactElement<{ children?: unknown }>;
  if (typeof el.type === 'function' && el.type.constructor.name === 'AsyncFunction') {
    return resolveAsync(await (el.type as (p: unknown) => Promise<unknown>)(el.props));
  }
  const children = el.props.children;
  if (children === undefined) return el;
  const resolved = await Promise.all(
    (Array.isArray(children) ? children : [children]).map((c) =>
      isValidElement(c) ? resolveAsync(c) : Promise.resolve(c),
    ),
  );
  return {
    ...el,
    props: { ...el.props, children: Array.isArray(children) ? resolved : resolved[0] },
  };
}

const MODELS = {
  currency: 'USD',
  models: [
    {
      model: 'm-token',
      unit: 'token',
      provider: 'anthropic',
      usdPerMillionTokens: { input: 3, output: 15 },
      windows: [],
    },
    { model: 'm-image', unit: 'image', provider: 'z-ai', usdPerUnit: 0.04 },
    { model: 'm-free', unit: 'free', provider: 'anthropic', usdPerUnit: 0 },
  ],
};

async function renderSection() {
  const el = await KeysSection({ organizationId: 'org_1', actorUserId: 'user_1' });
  return render(await resolveAsync(el));
}

describe('the keys section', () => {
  it('reads the list and the price list for the org it was handed', async () => {
    service.listKeys.mockResolvedValue({ keys: [], spendUnavailable: false });
    service.listModels.mockResolvedValue(MODELS);
    await renderSection();
    const actor = { organizationId: 'org_1', actorUserId: 'user_1' };
    expect(service.listKeys).toHaveBeenCalledWith(actor);
    expect(service.listModels).toHaveBeenCalledWith(actor);
    expect(screen.getByText('No keys yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create key' })).toBeTruthy();
  });

  it('groups the models under their provider’s name, providers by name', async () => {
    service.listKeys.mockResolvedValue({ keys: [], spendUnavailable: false });
    service.listModels.mockResolvedValue(MODELS);
    await renderSection();
    const rows = screen.getByTestId('mint-model-groups').querySelectorAll(':scope > li');
    expect([...rows].map((r) => r.getAttribute('data-provider'))).toEqual(['anthropic', 'z-ai']);
    expect(screen.getByRole('checkbox', { name: 'Anthropic, all 2 models allowed' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Z.ai, its model is allowed' })).toBeTruthy();
  });

  it('keeps working against a price list that names no provider yet', async () => {
    service.listKeys.mockResolvedValue({ keys: [], spendUnavailable: false });
    service.listModels.mockResolvedValue({
      currency: 'USD',
      models: MODELS.models.map(({ provider: _provider, ...rest }) => rest),
    });
    await renderSection();
    expect(screen.getByRole('checkbox', { name: 'Other, all 3 models allowed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Other models' }));
    expect(screen.getAllByRole('checkbox', { name: /, Allowed$/ })).toHaveLength(3);
  });

  it('prices every model on its own terms in the picker', async () => {
    service.listKeys.mockResolvedValue({ keys: [], spendUnavailable: false });
    service.listModels.mockResolvedValue({
      ...MODELS,
      models: [...MODELS.models, { model: 'm-token', unit: 'image', usdPerUnit: 1 }],
    });
    await renderSection();
    for (const name of ['Anthropic models', 'Z.ai models']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }
    expect(screen.getByText('$3.00 in · $15.00 out per 1M tokens')).toBeTruthy();
    expect(screen.getByText('$0.04 per image')).toBeTruthy();
    expect(screen.getByText('Free')).toBeTruthy();
    // a model that repeats (a variant) is offered once
    expect(screen.getAllByText('m-token', { selector: 'span' })).toHaveLength(1);
  });

  it('renders each key’s own fields, hides a revoked key and keeps an expired one', async () => {
    service.listKeys.mockResolvedValue({
      keys: [
        key(),
        key({
          keyId: 8,
          name: 'old',
          prefix: 'sk-zz',
          status: 'revoked',
          lastUsedAt: '2026-12-05T10:00:00.000Z',
          models: ['m-token', 'm-gone'],
          quotaMicroUsd: null,
          quotaUsedMicroUsd: 0,
          spendLast30DaysMicroUsd: 0,
        }),
        key({
          keyId: 9,
          name: 'lapsed',
          status: 'expired',
          expiresAt: '2026-11-01T00:00:00.000Z',
          models: ['m-token', 'm-gone'],
          quotaMicroUsd: null,
          quotaUsedMicroUsd: 0,
        }),
      ],
      spendUnavailable: false,
    });
    service.listModels.mockResolvedValue(MODELS);
    await renderSection();
    const rows = screen.getAllByTestId('key-row');
    // the revoked key ('old') has no row; the expired one stays
    expect(rows.map((r) => r.getAttribute('data-status'))).toEqual(['active', 'expired']);
    expect(screen.queryByText('old')).toBeNull();
    expect(screen.queryByText('sk-zz')).toBeNull();
    expect(screen.queryByText('Revoked')).toBeNull();
    const active = within(rows[0]!);
    expect(active.getByText('sk-ab12')).toBeTruthy();
    expect(active.getByText('Active')).toBeTruthy();
    expect(active.getByText('Never')).toBeTruthy();
    expect(active.getByText('No expiry')).toBeTruthy();
    expect(active.getByText('All models')).toBeTruthy();
    expect(active.getByText('$12.40 of $50.00')).toBeTruthy();
    expect(active.getByText('$3.10')).toBeTruthy();
    expect(active.getByRole('button', { name: 'Revoke ci-bot' })).toBeTruthy();
    const expired = within(rows[1]!);
    expect(expired.getByText('Expired')).toBeTruthy();
    expect(expired.getByText('2 models')).toBeTruthy();
    expect(expired.getByText('no longer available', { exact: false })).toBeTruthy();
    expect(expired.getByText('$0.00 · no limit')).toBeTruthy();
    expect(expired.queryByRole('button', { name: /Revoke/ })).toBeNull();
    expect(screen.getByText('Spend, last 30 days')).toBeTruthy();
    // no secret is anywhere in the list
    expect(document.body.textContent).not.toMatch(/sk-[a-z]+-/);
  });

  it('says unavailable — never $0.00 — when the spend read failed', async () => {
    service.listKeys.mockResolvedValue({
      keys: [key({ quotaUsedMicroUsd: null, spendLast30DaysMicroUsd: null })],
      spendUnavailable: true,
    });
    service.listModels.mockResolvedValue(MODELS);
    await renderSection();
    expect(screen.getByTestId('spend-unavailable')).toBeTruthy();
    expect(screen.getAllByText('Unavailable')).toHaveLength(2);
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  it('shows the empty state, and no spend notice, when every key of the org is revoked', async () => {
    service.listKeys.mockResolvedValue({
      keys: [key({ status: 'revoked' }), key({ keyId: 8, name: 'old', status: 'revoked' })],
      spendUnavailable: true,
    });
    service.listModels.mockResolvedValue(MODELS);
    await renderSection();
    expect(screen.queryAllByTestId('key-row')).toHaveLength(0);
    expect(screen.getByText('No keys yet')).toBeTruthy();
    expect(screen.queryByTestId('spend-unavailable')).toBeNull();
  });

  it('still creates a name-only key when only the price list is unreadable', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.listKeys.mockResolvedValue({
      keys: [key({ models: ['m-x'] })],
      spendUnavailable: false,
    });
    service.listModels.mockRejectedValue(new Error('down'));
    await renderSection();
    expect(screen.getByTestId('mint-models-unavailable')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create key' })).toBeTruthy();
    expect(screen.queryByText('no longer available', { exact: false })).toBeNull();
    log.mockRestore();
  });

  it('shows only the error card — no mint form — when the list cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.listKeys.mockRejectedValue(new Error('down'));
    service.listModels.mockResolvedValue(MODELS);
    await renderSection();
    expect(screen.getByText('Your keys couldn’t be loaded')).toBeTruthy();
    expect(screen.queryByText('No keys yet')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create key' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refresh).toHaveBeenCalled();
    log.mockRestore();
  });

  it('shows the not-available state where the gateway is not configured', async () => {
    service.listKeys.mockRejectedValue(
      new SelfServeApiUnavailableError('gateway', 'not_configured', 'x'),
    );
    service.listModels.mockRejectedValue(
      new SelfServeApiUnavailableError('gateway', 'not_configured', 'x'),
    );
    await renderSection();
    expect(screen.getByTestId('keys-not-available').textContent).toContain(
      'aren’t available on this deployment',
    );
    expect(screen.queryByRole('button', { name: 'Create key' })).toBeNull();
  });

  it('shows one plain notice for a suspended organization', async () => {
    service.listKeys.mockRejectedValue(new OrganizationSuspendedError('org_1', 'Acme'));
    service.listModels.mockRejectedValue(new OrganizationSuspendedError('org_1', 'Acme'));
    await renderSection();
    expect(screen.getByTestId('keys-suspended')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create key' })).toBeNull();
  });
});
