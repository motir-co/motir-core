// @vitest-environment happy-dom
import { isValidElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import { PUBLISHED_FIXTURE, setLegalManifest } from '../helpers/legalManifest';

/**
 * Settings › Organization › API keys — the ROUTE, its two Server Actions and the
 * server-rendered sections (MOTIR-12940 · Story MOTIR-12472). The shared service is
 * mocked: every rule (the fee, the minimum, billing rights, suspension) is ITS to
 * prove; this file proves the page decides existence before anything renders, that
 * neither action takes an org from the browser, that a failed read is never drawn
 * as $0.00 or an empty list, and that a suspended org is answered with one message.
 */

class NotFoundSentinel extends Error {}
class RedirectSentinel extends Error {
  constructor(readonly to: string) {
    super(to);
  }
}

const getSession = vi.hoisted(() => vi.fn());
const isCloudBilling = vi.hoisted(() => vi.fn(() => true));
const resolveActiveOrganizationForPane = vi.hoisted(() => vi.fn());
const service = vi.hoisted(() => ({
  getBalance: vi.fn(),
  listPurchases: vi.fn(),
  previewFee: vi.fn(),
  startPurchase: vi.fn(),
  // The keys section (MOTIR-12941) renders in the same stack; an empty, readable list.
  listKeys: vi.fn(async () => ({ keys: [], spendUnavailable: false })),
  listModels: vi.fn(async () => ({ currency: 'USD', models: [] })),
}));
const refresh = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());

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
  notFound: vi.fn(() => {
    throw new NotFoundSentinel();
  }),
  redirect: vi.fn((to: string) => {
    throw new RedirectSentinel(to);
  }),
  useRouter: () => ({ refresh, replace }),
  usePathname: () => '/settings/organization/api-keys',
  useSearchParams: () => new URLSearchParams(''),
}));

const { OrganizationSuspendedError, OrganizationNotFoundError } =
  await import('@/lib/organizations/errors');
const { SelfServeApiForbiddenError, SelfServeApiPurchaseRefusedError } =
  await import('@/lib/selfServeApi/errors');
const { default: OrganizationApiKeysPage } =
  await import('@/app/(authed)/settings/organization/api-keys/page');
const { ApiKeysPaneBody } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/ApiKeysPaneBody');
const { ApiBalanceSection } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/ApiBalanceSection');
const actions = await import('@/app/(authed)/settings/organization/api-keys/actions');

const SESSION = { user: { id: 'user_1' } };
const ADMIN = { organization: { id: 'org_1', name: 'Acme' }, role: 'admin' };
const MEMBER = { organization: { id: 'org_1', name: 'Acme' }, role: 'member' };
const NO_QUERY = Promise.resolve({});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  isCloudBilling.mockReturnValue(true);
});

describe('the page decides existence before it renders', () => {
  it('404s off-cloud as its FIRST statement, reading neither the session nor the org', async () => {
    isCloudBilling.mockReturnValue(false);
    await expect(OrganizationApiKeysPage({ searchParams: NO_QUERY })).rejects.toBeInstanceOf(
      NotFoundSentinel,
    );
    expect(getSession).not.toHaveBeenCalled();
    expect(resolveActiveOrganizationForPane).not.toHaveBeenCalled();
  });

  it('sends a signed-out visitor to sign in', async () => {
    getSession.mockResolvedValue(null);
    await expect(OrganizationApiKeysPage({ searchParams: NO_QUERY })).rejects.toMatchObject({
      to: '/sign-in',
    });
  });

  it('says there is no active organization, reading nothing', async () => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(null);
    const el = (await OrganizationApiKeysPage({ searchParams: NO_QUERY })) as ReactElement<{
      children: ReactElement<{ title: string }>;
    }>;
    expect(el.props.children.props.title).toBe('No organization');
    expect(service.getBalance).not.toHaveBeenCalled();
  });

  it('gives a member without the billing right the forbidden state — no service read, no form', async () => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(MEMBER);
    const el = (await OrganizationApiKeysPage({ searchParams: NO_QUERY })) as ReactElement<{
      children: ReactElement<{ title: string }>;
    }>;
    expect(el.props.children.props.title).toBe('You don’t have access to API keys');
    expect(service.getBalance).not.toHaveBeenCalled();
    expect(service.listPurchases).not.toHaveBeenCalled();
  });

  it('renders the header over ONE Suspense body for an owner or admin, settled org and actor only', async () => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
    const el = (await OrganizationApiKeysPage({
      searchParams: Promise.resolve({ purchases: '40' }),
    })) as ReactElement;
    const { container } = render(el);
    expect(screen.getByRole('heading', { level: 1, name: 'API keys' })).toBeTruthy();
    expect(container.textContent).toContain('Organization · Billing');
    // The body is the one section stack, handed the org the SERVER settled.
    const body = findElement(el, ApiKeysPaneBody);
    expect(body?.props).toEqual({
      organizationId: 'org_1',
      actorUserId: 'user_1',
      purchasesLimit: 40,
      // No terms and no docs root are configured in a test process (MOTIR-12485).
      termsUrl: null,
      developerUrl: null,
    });
  });

  it('resolves the model API terms and developer page on the server and hands them down as strings', async () => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
    const restore = setLegalManifest([
      ...PUBLISHED_FIXTURE,
      {
        slug: 'api-terms',
        title: 'Model API Terms',
        version: '1.0.0',
        effectiveDate: null,
        changeSummary: null,
        url: 'https://terms.example/legal/api-terms',
      },
    ]);
    vi.stubEnv('MOTIR_DOCS_URL', 'https://docs.example/docs/');
    try {
      const el = (await OrganizationApiKeysPage({ searchParams: NO_QUERY })) as ReactElement;
      const body = findElement(el, ApiKeysPaneBody);
      expect(body?.props.termsUrl).toBe('https://terms.example/legal/api-terms');
      expect(body?.props.developerUrl).toBe('https://docs.example/docs/model-api');
    } finally {
      restore();
      vi.unstubAllEnvs();
    }
  });
});

/** Depth-first search of an element tree for the first element of `type`. */
function findElement(node: unknown, type: unknown): ReactElement<Record<string, unknown>> | null {
  if (!isValidElement(node)) return null;
  if (node.type === type) return node as ReactElement<Record<string, unknown>>;
  const children = (node.props as { children?: unknown }).children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findElement(child, type);
    if (found) return found;
  }
  return null;
}

describe('the two Server Actions settle the org from the session', () => {
  it('declare no org parameter at all', () => {
    expect(actions.previewApiBalancePurchase.length).toBe(1);
    expect(actions.startApiBalancePurchase.length).toBe(1);
  });

  it('preview: answers the shared service’s fee for the org the server settled', async () => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
    service.previewFee.mockReturnValue({
      ok: true,
      amountCents: 1000,
      feeCents: 80,
      totalCents: 1080,
    });
    await expect(actions.previewApiBalancePurchase(1000)).resolves.toEqual({
      ok: true,
      amountCents: 1000,
      feeCents: 80,
      totalCents: 1080,
    });
    expect(resolveActiveOrganizationForPane).toHaveBeenCalledWith('user_1');
    expect(service.previewFee).toHaveBeenCalledWith(1000);
  });

  it('preview: carries the service’s own refusal reasons', async () => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
    service.previewFee.mockReturnValue({ ok: false, reason: 'below_minimum' });
    await expect(actions.previewApiBalancePurchase(100)).resolves.toEqual({
      ok: false,
      reason: 'below_minimum',
    });
    service.previewFee.mockReturnValue({ ok: false, reason: 'above_maximum' });
    await expect(actions.previewApiBalancePurchase(10 ** 9)).resolves.toEqual({
      ok: false,
      reason: 'above_maximum',
    });
  });

  it('preview: a fault in the service is `unavailable`, logged by name only', async () => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.previewFee.mockImplementation(() => {
      throw new Error('boom with a secret');
    });
    await expect(actions.previewApiBalancePurchase(1000)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
    log.mockRestore();
  });

  it.each([
    ['off-cloud', () => isCloudBilling.mockReturnValue(false), 'unavailable'],
    ['signed out', () => getSession.mockResolvedValue(null), 'forbidden'],
    [
      'no active org',
      () => {
        getSession.mockResolvedValue(SESSION);
        resolveActiveOrganizationForPane.mockResolvedValue(null);
      },
      'forbidden',
    ],
    [
      'a member without the billing right',
      () => {
        getSession.mockResolvedValue(SESSION);
        resolveActiveOrganizationForPane.mockResolvedValue(MEMBER);
      },
      'forbidden',
    ],
  ])('both actions refuse %s before calling the service', async (_name, arrange, reason) => {
    arrange();
    await expect(actions.previewApiBalancePurchase(1000)).resolves.toEqual({ ok: false, reason });
    await expect(actions.startApiBalancePurchase(1000)).resolves.toEqual({ ok: false, reason });
    expect(service.previewFee).not.toHaveBeenCalled();
    expect(service.startPurchase).not.toHaveBeenCalled();
  });

  it('start: opens a Checkout for the settled org, returning to THIS page’s own addresses', async () => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
    service.startPurchase.mockResolvedValue({ url: 'https://checkout.stripe.test/c/1' });
    await expect(actions.startApiBalancePurchase(2500)).resolves.toEqual({
      ok: true,
      url: 'https://checkout.stripe.test/c/1',
    });
    const input = service.startPurchase.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).toMatchObject({
      organizationId: 'org_1',
      actorUserId: 'user_1',
      amountCents: 2500,
    });
    expect(String(input.successUrl)).toMatch(
      /\/settings\/organization\/api-keys\?checkout=success$/,
    );
    expect(String(input.cancelUrl)).toMatch(/\/settings\/organization\/api-keys\?checkout=cancel$/);
  });

  it.each([
    [new SelfServeApiPurchaseRefusedError('below_minimum'), 'below_minimum'],
    [new SelfServeApiPurchaseRefusedError('above_maximum'), 'above_maximum'],
    [new SelfServeApiPurchaseRefusedError('org_closing'), 'org_closing'],
    [new OrganizationSuspendedError('org_1', 'Acme'), 'suspended'],
    [new SelfServeApiForbiddenError(), 'forbidden'],
    [new OrganizationNotFoundError('org_1'), 'forbidden'],
    [new Error('gateway exploded'), 'unavailable'],
  ])('start: maps %s to `%s`, passing no provider string through', async (err, reason) => {
    getSession.mockResolvedValue(SESSION);
    resolveActiveOrganizationForPane.mockResolvedValue(ADMIN);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.startPurchase.mockRejectedValue(err);
    const result = await actions.startApiBalancePurchase(2500);
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain('exploded');
    log.mockRestore();
  });
});

describe('the pane body — one section stack, each read failing alone', () => {
  const PURCHASES = {
    purchases: [
      {
        id: 'p1',
        amountCents: 1000,
        feeCents: 80,
        totalCents: 1080,
        status: 'paid',
        createdAt: '2026-12-12T10:00:00.000Z',
        paidAt: '2026-12-12T10:05:00.000Z',
      },
    ],
    nextCursor: null,
  };

  async function renderBody(limit = 20) {
    const el = await ApiKeysPaneBody({
      organizationId: 'org_1',
      actorUserId: 'user_1',
      purchasesLimit: limit,
    });
    // The section components are async server components; resolve the ones the stack holds.
    return el;
  }

  it('reads the balance and the purchases once each, for the org it was handed', async () => {
    service.getBalance.mockResolvedValue({
      organizationId: 'org_1',
      apiBalanceMicroUsd: 10_000_000,
    });
    service.listPurchases.mockResolvedValue(PURCHASES);
    await renderBody(40);
    expect(service.getBalance).toHaveBeenCalledWith({
      organizationId: 'org_1',
      actorUserId: 'user_1',
    });
    expect(service.listPurchases).toHaveBeenCalledWith({
      organizationId: 'org_1',
      actorUserId: 'user_1',
      limit: 40,
    });
  });

  it('replaces the whole stack with one plain message for a suspended organization', async () => {
    service.getBalance.mockRejectedValue(new OrganizationSuspendedError('org_1', 'Acme'));
    service.listPurchases.mockRejectedValue(new OrganizationSuspendedError('org_1', 'Acme'));
    const el = await renderBody();
    render(await resolveAsync(el));
    expect(screen.getByRole('alert').textContent).toContain('This organization is suspended.');
    expect(screen.queryByText('Buy API balance')).toBeNull();
    expect(screen.queryByText('Continue to checkout')).toBeNull();
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  it('a failed balance read leaves the other sections rendered, and never draws $0.00', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.getBalance.mockRejectedValue(new Error('motir-ai down'));
    service.listPurchases.mockResolvedValue(PURCHASES);
    const el = await renderBody();
    render(await resolveAsync(el));
    expect(screen.getByText('Your API balance is temporarily unavailable')).toBeTruthy();
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.getByText('Continue to checkout')).toBeTruthy();
    expect(screen.getAllByTestId('purchase-row')).toHaveLength(1);
    log.mockRestore();
  });

  it('a failed purchases read shows the unavailable state and never an empty list', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.getBalance.mockResolvedValue({
      organizationId: 'org_1',
      apiBalanceMicroUsd: 10_000_000,
    });
    service.listPurchases.mockRejectedValue(new Error('motir-ai down'));
    const el = await renderBody();
    render(await resolveAsync(el));
    expect(screen.getByText('Your purchases couldn’t be loaded')).toBeTruthy();
    expect(screen.queryByText('No purchases yet')).toBeNull();
    expect(screen.getByTestId('api-balance-figure').textContent).toBe('$10.00');
    log.mockRestore();
  });

  it('offers Load more only while the read says there is more and the ceiling is not reached', async () => {
    service.getBalance.mockResolvedValue({ organizationId: 'org_1', apiBalanceMicroUsd: 0 });
    service.listPurchases.mockResolvedValue({ ...PURCHASES, nextCursor: 'c2' });
    render(await resolveAsync(await renderBody(20)));
    expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();
    cleanup();
    render(await resolveAsync(await renderBody(100)));
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});

/** Resolve the async server components in a tree into plain elements RTL can render. */
async function resolveAsync(node: unknown): Promise<ReactElement> {
  if (!isValidElement(node)) return node as ReactElement;
  const el = node as ReactElement<{ children?: unknown }>;
  // Only ASYNC components are server-only; a sync one (a client island) renders in place.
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

describe('the balance section', () => {
  async function section(micro: number | null) {
    return render(await ApiBalanceSection({ balance: { apiBalanceMicroUsd: micro } }));
  }

  it('shows the read’s answer in dollars, converted at 10,000 micro-dollars to the cent', async () => {
    await section(10_800_000);
    expect(screen.getByTestId('api-balance-figure').textContent).toBe('$10.80');
    expect(
      screen.getByText('Available to your API keys. Calls draw it down as they run.'),
    ).toBeTruthy();
    expect(screen.queryByTestId('api-balance-zero')).toBeNull();
  });

  it('a zero balance says so and points at this page’s own buy form', async () => {
    await section(0);
    expect(screen.getByTestId('api-balance-figure').textContent).toBe('$0.00');
    const notice = screen.getByTestId('api-balance-zero');
    expect(within(notice).getByText('No API balance yet.')).toBeTruthy();
    expect(within(notice).getByRole('link', { name: 'Buy API balance' }).getAttribute('href')).toBe(
      '#buy',
    );
  });

  it('never presents the figure as Motir AI credits — it names the credits only to separate them', async () => {
    await section(500_000);
    const card = screen.getByTestId('api-balance');
    expect(card.textContent).toContain('US dollars · separate from Motir AI credits');
    expect(card.textContent).not.toMatch(/credits? left|\d+ credits/i);
  });

  it('an unreadable balance is the unavailable state, never $0.00', async () => {
    await section(null);
    expect(screen.getByTestId('api-balance-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('api-balance-figure')).toBeNull();
    expect(screen.queryByText('$0.00')).toBeNull();
  });
});

describe('the purchases limit the address asks for', () => {
  it('defaults to one page, clamps to what a read serves, and ignores nonsense', async () => {
    const { purchasesLimitFrom, PURCHASES_MAX, PURCHASES_PAGE_SIZE } =
      await import('@/app/(authed)/settings/organization/api-keys/_components/apiKeysRoute');
    expect(purchasesLimitFrom(undefined)).toBe(PURCHASES_PAGE_SIZE);
    expect(purchasesLimitFrom('banana')).toBe(PURCHASES_PAGE_SIZE);
    expect(purchasesLimitFrom('5')).toBe(PURCHASES_PAGE_SIZE);
    expect(purchasesLimitFrom('2.5')).toBe(PURCHASES_PAGE_SIZE);
    expect(purchasesLimitFrom('60')).toBe(60);
    expect(purchasesLimitFrom(['40', '60'])).toBe(40);
    expect(purchasesLimitFrom('100000')).toBe(PURCHASES_MAX);
  });
});

describe('the balance section’s retry', () => {
  it('refreshes the route, re-running every read and nothing else', async () => {
    const { fireEvent } = await import('@testing-library/react');
    render(await ApiBalanceSection({ balance: { apiBalanceMicroUsd: null } }));
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
