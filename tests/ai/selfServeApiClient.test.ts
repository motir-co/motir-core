import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSelfServeBalance,
  getSelfServeUsage,
  listApiBalancePurchases,
  listPublicSelfServePrices,
  startApiBalancePurchase,
} from '@/lib/ai/motirAiClient';
import {
  API_BALANCE_PURCHASE_REFUSAL_REASONS,
  MotirAiApiBalancePurchaseRefusedError,
  MotirAiBadRequestError,
  MotirAiConfigError,
  MotirAiTimeoutError,
  MotirAiUnavailableError,
  apiBalancePurchaseRefusalOf,
} from '@/lib/ai/errors';

// The motir-core → motir-ai self-serve leaf (story MOTIR-12472): five calls over a
// stubbed `fetch` (the external network call). What only this layer owns: each
// call's method, path, query and body, the typed refusals, and refusing to turn an
// unreadable answer into a zero balance or an empty list.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });
}

function problem(code: string, detail: string, status: number) {
  return jsonResponse({ type: 'about:blank', title: code, status, code, detail }, status);
}

function stubFetch(response: Response) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function lastCall(fetchMock: ReturnType<typeof stubFetch>) {
  const [input, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  const url = new URL(input);
  return { url, init, headers: init.headers as Record<string, string> };
}

const PURCHASE = {
  id: 'p1',
  amountCents: 1000,
  feeCents: 80,
  totalCents: 1080,
  status: 'paid',
  createdAt: '2026-12-07T12:00:00.000Z',
  paidAt: '2026-12-07T12:01:30.000Z',
};

const USAGE = {
  coreOrganizationId: 'org_1',
  from: '2026-12-01T00:00:00.000Z',
  to: '2026-12-03T00:00:00.000Z',
  bucket: 'day',
  buckets: [
    {
      start: '2026-12-01T00:00:00.000Z',
      keys: [
        {
          selfServeKeyId: 'ssk_a',
          models: [{ model: 'qwen3-max', costMicroUsd: 1200, tokens: 4000, calls: 1 }],
          costMicroUsd: 1200,
          tokens: 4000,
          calls: 1,
        },
      ],
      costMicroUsd: 1200,
      tokens: 4000,
      calls: 1,
    },
  ],
  totals: { costMicroUsd: 1200, tokens: 4000, calls: 1 },
};

beforeEach(() => {
  process.env['MOTIR_AI_URL'] = 'https://ai.example.test/';
  process.env['MOTIR_AI_SERVICE_TOKEN'] = 'svc-token';
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('getSelfServeBalance', () => {
  it('GETs the balance with the org id and the service bearer, returning it as answered', async () => {
    const fetchMock = stubFetch(
      jsonResponse({ coreOrganizationId: 'org_1', apiBalanceMicroUsd: 18250000 }),
    );
    await expect(getSelfServeBalance('org_1')).resolves.toEqual({
      coreOrganizationId: 'org_1',
      apiBalanceMicroUsd: 18250000,
    });
    const { url, init, headers } = lastCall(fetchMock);
    expect(url.origin + url.pathname).toBe('https://ai.example.test/v1/selfserve/balance');
    expect(url.searchParams.get('coreOrganizationId')).toBe('org_1');
    expect(init.method).toBe('GET');
    expect(headers['Authorization']).toBe('Bearer svc-token');
  });

  it.each([0, -2500000])('returns a balance of %s as answered', async (apiBalanceMicroUsd) => {
    stubFetch(jsonResponse({ coreOrganizationId: 'org_1', apiBalanceMicroUsd }));
    await expect(getSelfServeBalance('org_1')).resolves.toMatchObject({ apiBalanceMicroUsd });
  });

  it.each([
    ['a body that is not an object', jsonResponse([1])],
    ['a body with no balance', jsonResponse({ coreOrganizationId: 'org_1' })],
    ['a non-numeric balance', jsonResponse({ apiBalanceMicroUsd: '18' })],
    ['a body that is not JSON', new Response('nope', { status: 200 })],
  ])('throws unavailable on %s, never a zero balance', async (_name, response) => {
    stubFetch(response);
    await expect(getSelfServeBalance('org_1')).rejects.toBeInstanceOf(MotirAiUnavailableError);
  });
});

describe('getSelfServeUsage', () => {
  const query = {
    coreOrganizationId: 'org_1',
    from: '2026-12-01T00:00:00Z',
    to: '2026-12-03T00:00:00Z',
    bucket: 'day' as const,
  };

  it('forwards the window untouched and returns the answered usage', async () => {
    const fetchMock = stubFetch(jsonResponse(USAGE));
    await expect(getSelfServeUsage(query)).resolves.toEqual(USAGE);
    const { url } = lastCall(fetchMock);
    expect(url.pathname).toBe('/v1/selfserve/usage');
    expect(Object.fromEntries(url.searchParams)).toEqual(query);
  });

  it('answers an empty window as an ordinary answer', async () => {
    const empty = { ...USAGE, buckets: [], totals: { costMicroUsd: 0, tokens: 0, calls: 0 } };
    stubFetch(jsonResponse(empty));
    await expect(getSelfServeUsage(query)).resolves.toEqual(empty);
  });

  it('maps motir-ai’s window refusal to a bad request carrying its detail', async () => {
    stubFetch(problem('validation_error', 'from must be before to', 400));
    await expect(getSelfServeUsage(query)).rejects.toThrow(MotirAiBadRequestError);
  });

  it.each([
    ['no buckets list', { ...USAGE, buckets: undefined }],
    ['no totals', { ...USAGE, totals: undefined }],
    [
      'a bucket with no keys',
      { ...USAGE, buckets: [{ start: 'x', costMicroUsd: 1, tokens: 1, calls: 1 }] },
    ],
    [
      'a key whose model is unreadable',
      {
        ...USAGE,
        buckets: [
          {
            ...USAGE.buckets[0],
            keys: [{ ...USAGE.buckets[0]!.keys[0], models: [{ model: 3 }] }],
          },
        ],
      },
    ],
  ])('throws unavailable on %s', async (_name, body) => {
    stubFetch(jsonResponse(body));
    await expect(getSelfServeUsage(query)).rejects.toBeInstanceOf(MotirAiUnavailableError);
  });
});

describe('startApiBalancePurchase', () => {
  const input = {
    coreOrganizationId: 'org_1',
    amountCents: 1000,
    successUrl: 'https://app.test/settings/api-keys?purchase=success',
    cancelUrl: 'https://app.test/settings/api-keys?purchase=cancelled',
  };

  it('posts the amount unrounded, adding the idempotency key only when supplied', async () => {
    const withoutKey = stubFetch(jsonResponse({ url: 'https://checkout.stripe.test/c/1' }));
    await expect(startApiBalancePurchase({ ...input, amountCents: 1000.5 })).resolves.toEqual({
      url: 'https://checkout.stripe.test/c/1',
    });
    const first = lastCall(withoutKey);
    expect(first.url.pathname).toBe('/v1/api-balance/checkout-session');
    expect(first.init.method).toBe('POST');
    expect(JSON.parse(first.init.body as string)).toEqual({ ...input, amountCents: 1000.5 });

    const withKey = stubFetch(jsonResponse({ url: 'https://checkout.stripe.test/c/2' }));
    await startApiBalancePurchase({ ...input, idempotencyKey: 'co_attempt_1' });
    expect(JSON.parse(lastCall(withKey).init.body as string)).toEqual({
      ...input,
      idempotencyKey: 'co_attempt_1',
    });
  });

  it.each([
    ['validation_error', 'below_minimum: the amount is below $5.00', 400, 'below_minimum'],
    ['validation_error', 'above_maximum: the payment is above the ceiling', 400, 'above_maximum'],
    ['conflict', 'org_closing: the org is scheduled for deletion', 409, 'org_closing'],
  ])('maps %s “%s” to a typed refusal', async (code, detail, status, reason) => {
    stubFetch(problem(code, detail, status));
    const error = await startApiBalancePurchase(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MotirAiApiBalancePurchaseRefusedError);
    expect(error).toMatchObject({ reason, detail, code: 'MOTIR_AI_API_BALANCE_PURCHASE_REFUSED' });
  });

  it('leaves a plain 400 a bad request', async () => {
    stubFetch(problem('validation_error', 'amountCents must be a number', 400));
    await expect(startApiBalancePurchase(input)).rejects.toBeInstanceOf(MotirAiBadRequestError);
  });

  it.each([{}, { url: '' }, { url: 7 }])(
    'throws unavailable on a body %j with no Checkout url',
    async (body) => {
      stubFetch(jsonResponse(body));
      await expect(startApiBalancePurchase(input)).rejects.toBeInstanceOf(MotirAiUnavailableError);
    },
  );
});

describe('apiBalancePurchaseRefusalOf', () => {
  const base = { type: 'about:blank', title: 't', status: 400 };

  it('names the three contract reasons', () => {
    expect(API_BALANCE_PURCHASE_REFUSAL_REASONS).toEqual([
      'below_minimum',
      'above_maximum',
      'org_closing',
    ]);
  });

  it.each([
    [{ ...base, code: 'validation_error', detail: 'amountCents must be a number' }],
    [{ ...base, code: 'validation_error', detail: 'org_closing: wrong code for this reason' }],
    [{ ...base, code: 'conflict', detail: 'below_minimum: wrong code for this reason' }],
    [{ ...base, code: 'conflict' }],
    [{ ...base, code: 'internal_error', detail: 'below_minimum: x' }],
  ])('returns null for %j', (p) => {
    expect(apiBalancePurchaseRefusalOf(p as never)).toBeNull();
  });
});

describe('listApiBalancePurchases', () => {
  it('sends only the limit and cursor the caller supplied and returns the page as answered', async () => {
    const page = { purchases: [PURCHASE], nextCursor: 'c2' };
    const fetchMock = stubFetch(jsonResponse(page));
    await expect(
      listApiBalancePurchases({ coreOrganizationId: 'org_1', limit: 10, cursor: 'c1' }),
    ).resolves.toEqual(page);
    const { url } = lastCall(fetchMock);
    expect(url.pathname).toBe('/v1/api-balance/purchases');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      coreOrganizationId: 'org_1',
      limit: '10',
      cursor: 'c1',
    });
  });

  it('omits an absent limit and cursor, and returns an empty page as an ordinary answer', async () => {
    const fetchMock = stubFetch(jsonResponse({ purchases: [], nextCursor: null }));
    await expect(listApiBalancePurchases({ coreOrganizationId: 'org_1' })).resolves.toEqual({
      purchases: [],
      nextCursor: null,
    });
    expect([...lastCall(fetchMock).url.searchParams.keys()]).toEqual(['coreOrganizationId']);
  });

  it.each([
    ['no purchases list', { nextCursor: null }],
    [
      'an unreadable purchase',
      { purchases: [{ ...PURCHASE, status: 'refunded' }], nextCursor: null },
    ],
    ['an unreadable cursor', { purchases: [], nextCursor: 4 }],
  ])('throws unavailable on %s', async (_name, body) => {
    stubFetch(jsonResponse(body));
    await expect(listApiBalancePurchases({ coreOrganizationId: 'org_1' })).rejects.toBeInstanceOf(
      MotirAiUnavailableError,
    );
  });

  it('accepts a purchase that is not paid yet', async () => {
    const open = { ...PURCHASE, status: 'open', paidAt: null };
    stubFetch(jsonResponse({ purchases: [open], nextCursor: null }));
    await expect(listApiBalancePurchases({ coreOrganizationId: 'org_1' })).resolves.toMatchObject({
      purchases: [open],
    });
  });
});

describe('listPublicSelfServePrices', () => {
  const prices = {
    version: 1,
    currency: 'USD',
    models: [{ model: 'qwen3-max', unit: 'free', usdPerUnit: 0 }],
  };

  it('GETs the public route with no Authorization header, even without a service token', async () => {
    delete process.env['MOTIR_AI_SERVICE_TOKEN'];
    const fetchMock = stubFetch(jsonResponse(prices));
    await expect(listPublicSelfServePrices()).resolves.toEqual(prices);
    const { url, headers, init } = lastCall(fetchMock);
    expect(url.href).toBe('https://ai.example.test/v1/public/selfserve/prices');
    expect(init.method).toBe('GET');
    expect(headers['Authorization']).toBeUndefined();
  });

  it.each([2, undefined])('refuses an answered version of %s, naming it', async (version) => {
    stubFetch(jsonResponse({ ...prices, version }));
    await expect(listPublicSelfServePrices()).rejects.toThrow(String(version));
  });

  it('throws unavailable on a body with no models', async () => {
    stubFetch(jsonResponse({ version: 1, currency: 'USD' }));
    await expect(listPublicSelfServePrices()).rejects.toBeInstanceOf(MotirAiUnavailableError);
  });

  it.each([429, 503])('maps a %s to unavailable', async (status) => {
    stubFetch(problem(status === 429 ? 'rate_limited' : 'internal_error', 'try later', status));
    await expect(listPublicSelfServePrices()).rejects.toBeInstanceOf(MotirAiUnavailableError);
  });
});

describe('configuration and transport, for every call', () => {
  const calls: Array<[string, () => Promise<unknown>, boolean]> = [
    ['getSelfServeBalance', () => getSelfServeBalance('org_1'), true],
    [
      'getSelfServeUsage',
      () => getSelfServeUsage({ coreOrganizationId: 'o', from: 'a', to: 'b', bucket: 'hour' }),
      true,
    ],
    [
      'startApiBalancePurchase',
      () =>
        startApiBalancePurchase({
          coreOrganizationId: 'o',
          amountCents: 500,
          successUrl: 's',
          cancelUrl: 'c',
        }),
      true,
    ],
    ['listApiBalancePurchases', () => listApiBalancePurchases({ coreOrganizationId: 'o' }), true],
    ['listPublicSelfServePrices', () => listPublicSelfServePrices(), false],
  ];

  it.each(calls)(
    '%s throws a config error before any request when MOTIR_AI_URL is unset',
    async (_n, call) => {
      delete process.env['MOTIR_AI_URL'];
      const fetchMock = stubFetch(jsonResponse({}));
      await expect(call()).rejects.toBeInstanceOf(MotirAiConfigError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(calls.filter(([, , needsToken]) => needsToken))(
    '%s throws a config error before any request when the service token is unset',
    async (_n, call) => {
      delete process.env['MOTIR_AI_SERVICE_TOKEN'];
      const fetchMock = stubFetch(jsonResponse({}));
      await expect(call()).rejects.toBeInstanceOf(MotirAiConfigError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(calls)('%s maps a transport failure to unavailable', async (_n, call) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('fetch failed'))),
    );
    await expect(call()).rejects.toBeInstanceOf(MotirAiUnavailableError);
  });

  it.each(calls)('%s maps a 5xx to unavailable', async (_n, call) => {
    stubFetch(problem('internal_error', 'boom', 500));
    await expect(call()).rejects.toBeInstanceOf(MotirAiUnavailableError);
  });

  it.each(calls)('%s throws a timeout error when the deadline passes', async (_n, call) => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_input: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            }),
        ),
      );
      const pending = call().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pending).toBeInstanceOf(MotirAiTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });
});
