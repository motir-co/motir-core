import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appKeyLimitsProblem,
  liftGatewayAppKeyQuota,
  mintGatewayAppKey,
  readGatewayAppKeyRunDebit,
  readGatewayAppKeySpend,
  revokeGatewayAppKey,
  revokeGatewayAppKeysForProject,
} from '@/lib/gateway/appKeyClient';
import {
  GatewayAppKeyConfigError,
  GatewayAppKeyInvalidInputError,
  GatewayAppKeyRefusedError,
  GatewayAppKeyUnavailableError,
} from '@/lib/gateway/errors';
import * as runKeyClient from '@/lib/gateway/runKeyClient';
import { GATEWAY_RUN_KEY_TIMEOUT_MS } from '@/lib/gateway/runKeyClient';

// THE TENANT-APP KEY CLIENT (MOTIR-8339) against motir-gateway's
// `POST/DELETE /api/motir/app-keys` contract (`controller/motir_app_key.go`).
// The gateway is an external service across the open-core boundary, so `fetch`
// is the seam stubbed here, as the run-key client's tests do.

const GATEWAY = 'https://gateway.test';
const SECRET = 'app-key-mint-secret-value-of-enough-length';
const EXPIRES = new Date('2026-12-01T00:00:00.000Z');
const EXPIRES_S = Math.floor(EXPIRES.getTime() / 1000);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function minted(overrides: Record<string, unknown> = {}): Response {
  return json(
    {
      key: 'sk-app-key-1',
      keyId: 42,
      projectRef: 'proj_1',
      coreOrganizationId: 'org_1',
      expiresAt: EXPIRES_S,
      lane: 'app',
      ...overrides,
    },
    201,
  );
}

const MINT = {
  projectRef: 'proj_1',
  coreOrganizationId: 'org_1',
  expiresAt: EXPIRES,
  quota: 5_000_000,
  models: ['claude-sonnet-4-5', 'deepseek-v4-pro'],
};

function lastCall(fetchMock: ReturnType<typeof vi.fn>): [string, RequestInit] {
  return fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
}

beforeEach(() => {
  vi.stubEnv('MOTIR_GATEWAY_URL', `${GATEWAY}/`);
  vi.stubEnv('MOTIR_APP_KEY_MINT_SECRET', SECRET);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the request shape', () => {
  it('mints with POST, the app-key bearer, JSON, expiresAt in unix seconds, and the quota and models unchanged', async () => {
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);

    await expect(mintGatewayAppKey(MINT)).resolves.toEqual({
      key: 'sk-app-key-1',
      keyId: 42,
      projectRef: 'proj_1',
      coreOrganizationId: 'org_1',
      expiresAt: new Date(EXPIRES_S * 1000),
      lane: 'app',
    });
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/app-keys`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: `Bearer ${SECRET}`,
      'content-type': 'application/json',
    });
    expect(JSON.parse(String(init.body))).toEqual({
      projectRef: 'proj_1',
      coreOrganizationId: 'org_1',
      expiresAt: EXPIRES_S,
      quota: 5_000_000,
      models: ['claude-sonnet-4-5', 'deepseek-v4-pro'],
    });
  });

  it('mints with no ceiling as unlimitedQuota: true and no quota key, and answers the same shape', async () => {
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);

    await expect(mintGatewayAppKey({ ...MINT, quota: null })).resolves.toEqual({
      key: 'sk-app-key-1',
      keyId: 42,
      projectRef: 'proj_1',
      coreOrganizationId: 'org_1',
      expiresAt: new Date(EXPIRES_S * 1000),
      lane: 'app',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/app-keys`);
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual({
      projectRef: 'proj_1',
      coreOrganizationId: 'org_1',
      expiresAt: EXPIRES_S,
      unlimitedQuota: true,
      models: ['claude-sonnet-4-5', 'deepseek-v4-pro'],
    });
    expect('quota' in body).toBe(false);
  });

  it('sends a finite quota with no unlimitedQuota key', async () => {
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);
    await mintGatewayAppKey(MINT);
    const body = JSON.parse(String(lastCall(fetchMock)[1].body)) as Record<string, unknown>;
    expect('unlimitedQuota' in body).toBe(false);
    expect(body['quota']).toBe(5_000_000);
  });

  it.each([
    ['models []', { models: [] }],
    ["a model ''", { models: [''] }],
    ["a model '  '", { models: ['claude-sonnet-4-5', '  '] }],
    ["a model 'a,b'", { models: ['a,b'] }],
  ])('refuses a no-ceiling mint with %s and sends nothing', async (_name, limits) => {
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);
    expect(appKeyLimitsProblem(null, limits.models)).not.toBeNull();
    await expect(mintGatewayAppKey({ ...MINT, quota: null, ...limits })).rejects.toBeInstanceOf(
      GatewayAppKeyInvalidInputError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('appKeyLimitsProblem accepts a null quota with a valid list and still refuses a bad number', () => {
    expect(appKeyLimitsProblem(null, ['m-1'])).toBeNull();
    expect(appKeyLimitsProblem(7, ['m-1'])).toBeNull();
    for (const quota of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(appKeyLimitsProblem(quota, ['m-1'])).toMatch(/quota must be a positive safe integer/);
    }
  });

  it.each([
    ['quota 0', { quota: 0 }],
    ['quota -1', { quota: -1 }],
    ['quota 1.5', { quota: 1.5 }],
    ['quota NaN', { quota: Number.NaN }],
    ['a quota past the safe integers', { quota: Number.MAX_SAFE_INTEGER + 1 }],
    ['models []', { models: [] }],
    ["a model ''", { models: [''] }],
    ["a model '  '", { models: ['claude-sonnet-4-5', '  '] }],
    ["a model 'a,b'", { models: ['a,b'] }],
  ])('refuses %s with GatewayAppKeyInvalidInputError and sends nothing', async (_name, limits) => {
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);
    await expect(mintGatewayAppKey({ ...MINT, ...limits })).rejects.toBeInstanceOf(
      GatewayAppKeyInvalidInputError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a bad limit before reading the deployment config', async () => {
    vi.stubEnv('MOTIR_APP_KEY_MINT_SECRET', '');
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);
    await expect(mintGatewayAppKey({ ...MINT, quota: 0 })).rejects.toBeInstanceOf(
      GatewayAppKeyInvalidInputError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('revokes one key with DELETE on its keyId, and a project with DELETE on its url-encoded ref', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ keyId: 42, revoked: 1 }))
      .mockResolvedValueOnce(json({ projectRef: 'proj 1/&x', revoked: 2 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(revokeGatewayAppKey(42)).resolves.toEqual({ keyId: 42, revoked: 1 });
    let [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/app-keys/42`);
    expect(init.method).toBe('DELETE');
    expect(init.headers).toEqual({ Authorization: `Bearer ${SECRET}` });

    await expect(revokeGatewayAppKeysForProject('proj 1/&x')).resolves.toEqual({
      projectRef: 'proj 1/&x',
      revoked: 2,
    });
    [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/app-keys?projectRef=proj+1%2F%26x`);
    expect(new URL(url).searchParams.get('projectRef')).toBe('proj 1/&x');
    expect(init.method).toBe('DELETE');
    expect(init.headers).toEqual({ Authorization: `Bearer ${SECRET}` });
  });
});

describe('fail closed', () => {
  const calls = [
    () => mintGatewayAppKey(MINT),
    () => revokeGatewayAppKey(42),
    () => revokeGatewayAppKeysForProject('proj_1'),
    () => liftGatewayAppKeyQuota(42),
    () => readGatewayAppKeySpend(42),
  ];

  it.each([
    ['the gateway url unset', { MOTIR_GATEWAY_URL: '' }],
    ['the app-key secret unset', { MOTIR_APP_KEY_MINT_SECRET: '' }],
    ['the app-key secret blank', { MOTIR_APP_KEY_MINT_SECRET: '   ' }],
    [
      'only the run-key secret set',
      { MOTIR_APP_KEY_MINT_SECRET: '', MOTIR_RUN_KEY_MINT_SECRET: SECRET },
    ],
  ])('throws a config error and sends nothing with %s', async (_name, env) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);
    for (const call of calls) {
      await expect(call()).rejects.toBeInstanceOf(GatewayAppKeyConfigError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a gateway url carrying /v1 as a config error and sends nothing', async () => {
    vi.stubEnv('MOTIR_GATEWAY_URL', `${GATEWAY}/v1/`);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(mintGatewayAppKey(MINT)).rejects.toBeInstanceOf(GatewayAppKeyConfigError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes on a failure of the origin read that is not a config error unchanged', async () => {
    const surprise = new RangeError('surprise');
    vi.spyOn(runKeyClient, 'gatewayBaseUrl').mockImplementation(() => {
      throw surprise;
    });
    vi.stubGlobal('fetch', vi.fn());
    await expect(mintGatewayAppKey(MINT)).rejects.toBe(surprise);
  });
});

describe('refusals and unavailability', () => {
  it.each([
    [400, 'app_key_not_minted'],
    [401, 'app_key_unauthorized'],
    [503, 'app_keys_not_configured'],
  ])('a %i with the gateway JSON refusal is REFUSED with its code', async (status, code) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: { code, message: 'no' } }, status)),
    );
    const err = await mintGatewayAppKey(MINT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayAppKeyRefusedError);
    expect(err).toMatchObject({ status, code, message: 'no' });
  });

  it('a 4xx with no JSON body is refused as unknown', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 404, statusText: 'Not Found' })),
    );
    await expect(revokeGatewayAppKey(1)).rejects.toMatchObject({
      status: 404,
      code: 'unknown',
      message: 'Not Found',
    });
  });

  it.each([
    ['a 500', () => json({ error: { code: 'app_key_not_minted', message: 'db' } }, 500)],
    ['a 503 with a non-JSON body', () => new Response('<html>bad gateway</html>', { status: 503 })],
    ['a 502 with no status text', () => new Response(null, { status: 502 })],
  ])('%s is UNAVAILABLE', async (_name, respond) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond()),
    );
    await expect(revokeGatewayAppKeysForProject('p')).rejects.toBeInstanceOf(
      GatewayAppKeyUnavailableError,
    );
  });

  it('a network failure is UNAVAILABLE', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(mintGatewayAppKey(MINT)).rejects.toThrow(
      new GatewayAppKeyUnavailableError('fetch failed'),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw 'boom';
      }),
    );
    await expect(revokeGatewayAppKey(1)).rejects.toBeInstanceOf(GatewayAppKeyUnavailableError);
  });

  it('a stalled response is aborted at the deadline and UNAVAILABLE', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    const pending = mintGatewayAppKey(MINT).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(GATEWAY_RUN_KEY_TIMEOUT_MS);
    const err = await pending;
    expect(err).toBeInstanceOf(GatewayAppKeyUnavailableError);
    expect(String((err as Error).message)).toContain(`${GATEWAY_RUN_KEY_TIMEOUT_MS}ms`);
  });

  it.each([
    ['no key', { key: undefined }],
    ['an empty key', { key: '' }],
    ['no keyId', { keyId: undefined }],
    ['a string keyId', { keyId: '42' }],
  ])('a 201 with %s is UNAVAILABLE', async (_name, overrides) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => minted(overrides)),
    );
    await expect(mintGatewayAppKey(MINT)).rejects.toBeInstanceOf(GatewayAppKeyUnavailableError);
  });

  it('a 201 that is not JSON is UNAVAILABLE', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok', { status: 201 })),
    );
    await expect(mintGatewayAppKey(MINT)).rejects.toBeInstanceOf(GatewayAppKeyUnavailableError);
  });
});

describe('answers', () => {
  it('a 201 missing optional fields falls back to the request and the app lane', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ key: 'sk-x', keyId: 7 }, 201)),
    );
    await expect(mintGatewayAppKey(MINT)).resolves.toEqual({
      key: 'sk-x',
      keyId: 7,
      projectRef: 'proj_1',
      coreOrganizationId: 'org_1',
      expiresAt: EXPIRES,
      lane: 'app',
    });
  });

  it('a repeat revoke answering revoked: 0 resolves normally, and a body-less 200 reads as 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(json({ keyId: 42, revoked: 0 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(json(null)),
    );
    await expect(revokeGatewayAppKey(42)).resolves.toEqual({ keyId: 42, revoked: 0 });
    await expect(revokeGatewayAppKeysForProject('p')).resolves.toEqual({
      projectRef: 'p',
      revoked: 0,
    });
    await expect(revokeGatewayAppKey(43)).resolves.toEqual({ keyId: 43, revoked: 0 });
  });
});

// Lifting an existing key's quota ceiling in place (MOTIR-13555).
describe('liftGatewayAppKeyQuota', () => {
  it('POSTs to the key’s unlimited path with the app-key bearer and no body', async () => {
    const fetchMock = vi.fn(async () => json({ keyId: 42, updated: 1 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(liftGatewayAppKeyQuota(42)).resolves.toEqual({ keyId: 42, updated: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/app-keys/42/unlimited`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ Authorization: `Bearer ${SECRET}` });
    expect(init.body).toBeUndefined();
  });

  it.each([
    ['updated: 0', () => json({ keyId: 42, updated: 0 })],
    ['no updated field', () => json({ keyId: 42 })],
    ['a non-numeric updated', () => json({ keyId: 42, updated: 'one' })],
    ['a body that is not JSON', () => new Response('ok', { status: 200 })],
  ])('resolves as a success with nothing changed on %s', async (_name, respond) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond()),
    );
    await expect(liftGatewayAppKeyQuota(42)).resolves.toEqual({ keyId: 42, updated: 0 });
  });

  it.each([
    [400, 'app_keys_not_lifted'],
    [401, 'app_key_unauthorized'],
    [503, 'app_keys_not_configured'],
  ])('a %i with the gateway JSON refusal is REFUSED with its code', async (status, code) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: { code, message: 'no' } }, status)),
    );
    const err = await liftGatewayAppKeyQuota(42).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayAppKeyRefusedError);
    expect(err).toMatchObject({ status, code, message: 'no' });
  });

  it.each([
    ['a 500', () => json({ error: { code: 'app_keys_not_lifted', message: 'db' } }, 500)],
    ['a 503 with a non-JSON body', () => new Response('<html>bad gateway</html>', { status: 503 })],
  ])('%s is UNAVAILABLE', async (_name, respond) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond()),
    );
    await expect(liftGatewayAppKeyQuota(42)).rejects.toBeInstanceOf(GatewayAppKeyUnavailableError);
  });

  it('a stalled response is aborted at the deadline and UNAVAILABLE', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    const pending = liftGatewayAppKeyQuota(42).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(GATEWAY_RUN_KEY_TIMEOUT_MS);
    expect(await pending).toBeInstanceOf(GatewayAppKeyUnavailableError);
  });

  it('sends nothing when the secret is empty', async () => {
    vi.stubEnv('MOTIR_APP_KEY_MINT_SECRET', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(liftGatewayAppKeyQuota(42)).rejects.toBeInstanceOf(GatewayAppKeyConfigError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('readGatewayAppKeySpend', () => {
  it('GETs the key’s usage path with the app-key bearer and no body, and answers the two figures alone', async () => {
    const fetchMock = vi.fn(async () =>
      json({ keyId: 42, usedQuota: 300_000, remainingQuota: 1_200_000, key: 'sk-x', models: [] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(readGatewayAppKeySpend(42)).resolves.toEqual({
      keyId: 42,
      usedQuota: 300_000,
      remainingQuota: 1_200_000,
      unlimitedQuota: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/app-keys/42/usage`);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Authorization: `Bearer ${SECRET}` });
    expect(init.body).toBeUndefined();
  });

  it('answers a remainder at or below zero as the gateway stores it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ keyId: 7, usedQuota: 0, remainingQuota: -25 })),
    );
    await expect(readGatewayAppKeySpend(7)).resolves.toEqual({
      keyId: 7,
      usedQuota: 0,
      remainingQuota: -25,
      unlimitedQuota: false,
    });
  });

  it.each([
    [true, true],
    [false, false],
    ['true', false],
    [1, false],
    [null, false],
  ] as const)('reads unlimitedQuota %j as no ceiling: %j', async (answered, unlimitedQuota) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({ keyId: 7, usedQuota: 9, remainingQuota: 0, unlimitedQuota: answered }),
      ),
    );
    await expect(readGatewayAppKeySpend(7)).resolves.toEqual({
      keyId: 7,
      usedQuota: 9,
      remainingQuota: 0,
      unlimitedQuota,
    });
  });

  it.each([
    [400, 'invalid_app_key_request'],
    [401, 'app_key_unauthorized'],
    [404, 'app_key_not_found'],
    [503, 'app_keys_not_configured'],
  ])('a %i with the gateway JSON refusal is REFUSED with its code', async (status, code) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: { code, message: 'no' } }, status)),
    );
    const err = await readGatewayAppKeySpend(42).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayAppKeyRefusedError);
    expect(err).toMatchObject({ status, code, message: 'no' });
  });

  it.each([
    ['a 500', () => json({ error: { code: 'app_key_usage_not_read', message: 'db' } }, 500)],
    ['a 503 with a non-JSON body', () => new Response('<html>bad gateway</html>', { status: 503 })],
    ['a 200 that is not JSON', () => new Response('ok', { status: 200 })],
    ['a 200 with no usedQuota', () => json({ keyId: 42, remainingQuota: 5 })],
    ['a 200 with no remainingQuota', () => json({ keyId: 42, usedQuota: 5 })],
    ['a 200 with a non-numeric figure', () => json({ usedQuota: '5', remainingQuota: 5 })],
    ['a 200 with a null figure', () => json({ usedQuota: 5, remainingQuota: null })],
  ])('%s is UNAVAILABLE', async (_name, respond) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond()),
    );
    await expect(readGatewayAppKeySpend(42)).rejects.toBeInstanceOf(GatewayAppKeyUnavailableError);
  });

  it('a network failure is UNAVAILABLE', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(readGatewayAppKeySpend(42)).rejects.toBeInstanceOf(GatewayAppKeyUnavailableError);
  });
});

// MOTIR-13655: what one app key was debited over a single run's window.
describe('readGatewayAppKeyRunDebit', () => {
  const FROM = 1_700_000_000;
  const TO = FROM + 600;
  const at = (seconds: number) => new Date(seconds * 1000);
  const bound = { from: at(FROM), to: at(TO) };
  const DEBIT = { keyId: 42, from: FROM, to: TO, debitedQuota: 300_000 };
  const answering = (body: unknown, status = 200) => {
    const fetchMock = vi.fn(async () => json(body, status));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('GETs the debit path with the window in unix seconds and the bearer, and answers the figure alone', async () => {
    const fetchMock = answering({ ...DEBIT, key: 'sk-x' });
    await expect(readGatewayAppKeyRunDebit(42, bound)).resolves.toEqual({
      keyId: 42,
      debitedQuota: 300_000,
    });
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/app-keys/42/debit?from=${FROM}&to=${TO}`);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Authorization: `Bearer ${SECRET}` });
    expect(init.body).toBeUndefined();
  });

  it('rounds the window inward, so no second outside the run is asked for', async () => {
    const fetchMock = answering({ ...DEBIT, from: FROM + 1, debitedQuota: 0 });
    await readGatewayAppKeyRunDebit(42, {
      from: new Date(FROM * 1000 + 1),
      to: new Date(TO * 1000 + 999),
    });
    expect(lastCall(fetchMock)[0]).toContain(`?from=${FROM + 1}&to=${TO}`);
  });

  it('a window holding no whole second is zero, with no request', async () => {
    const fetchMock = answering(DEBIT);
    await expect(
      readGatewayAppKeyRunDebit(42, {
        from: new Date(FROM * 1000 + 100),
        to: new Date(FROM * 1000 + 900),
      }),
    ).resolves.toEqual({ keyId: 42, debitedQuota: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a live run is read up to the moment of each call, and asks again every time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at(FROM + 60));
    const fetchMock = vi.fn(async (url: string) => {
      const to = Number(new URL(url).searchParams.get('to'));
      return json({ ...DEBIT, to, debitedQuota: to - FROM });
    });
    vi.stubGlobal('fetch', fetchMock);
    const live = { from: at(FROM), to: null };
    await expect(readGatewayAppKeyRunDebit(42, live)).resolves.toMatchObject({ debitedQuota: 60 });
    vi.setSystemTime(at(FROM + 90));
    await expect(readGatewayAppKeyRunDebit(42, live)).resolves.toMatchObject({ debitedQuota: 90 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a zero keyId', 0, bound],
    ['a negative keyId', -1, bound],
    ['a fractional keyId', 1.5, bound],
    ['an unsafe keyId', Number.MAX_SAFE_INTEGER + 1, bound],
    ['an invalid from', 42, { ...bound, from: new Date(NaN) }],
    ['a from that is no date', 42, { ...bound, from: 'x' as unknown as Date }],
    ['an invalid to', 42, { ...bound, to: new Date(NaN) }],
    ['a missing to', 42, { from: bound.from } as unknown as typeof bound],
    ['a from before the epoch', 42, { ...bound, from: new Date(-1) }],
    ['an empty window', 42, { from: at(FROM), to: at(FROM) }],
    ['a reversed window', 42, { from: at(TO), to: at(FROM) }],
    ['an end in the future', 42, { from: at(FROM), to: new Date(Date.now() + 3_600_000) }],
    ['a live run that starts later', 42, { from: new Date(Date.now() + 3_600_000), to: null }],
  ])('%s is INVALID INPUT and sends nothing', async (_name, keyId, window) => {
    const fetchMock = answering(DEBIT);
    await expect(readGatewayAppKeyRunDebit(keyId, window)).rejects.toBeInstanceOf(
      GatewayAppKeyInvalidInputError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('with the address unset is a CONFIG error and sends nothing', async () => {
    vi.stubEnv('MOTIR_GATEWAY_URL', '');
    const fetchMock = answering(DEBIT);
    await expect(readGatewayAppKeyRunDebit(42, bound)).rejects.toBeInstanceOf(
      GatewayAppKeyConfigError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'invalid_app_key_request'],
    [401, 'app_key_unauthorized'],
    [404, 'app_key_not_found'],
    [503, 'app_keys_not_configured'],
  ])('a %i with the gateway JSON refusal is REFUSED with its code', async (status, code) => {
    answering({ error: { code, message: 'no' } }, status);
    const err = await readGatewayAppKeyRunDebit(42, bound).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayAppKeyRefusedError);
    expect(err).toMatchObject({ status, code, message: 'no' });
  });

  it.each([
    ['a 500', { error: { code: 'app_key_debit_not_read', message: 'db' } }, 500],
    ['another key', { ...DEBIT, keyId: 43 }, 200],
    ['another start', { ...DEBIT, from: FROM - 1 }, 200],
    ['another end', { ...DEBIT, to: TO + 1 }, 200],
    ['no figure', { keyId: 42, from: FROM, to: TO }, 200],
    ['a string figure', { ...DEBIT, debitedQuota: '5' }, 200],
    ['a fractional figure', { ...DEBIT, debitedQuota: 1.5 }, 200],
    ['a negative figure', { ...DEBIT, debitedQuota: -1 }, 200],
    ['the lifetime figures', { keyId: 42, usedQuota: 9, remainingQuota: 1 }, 200],
    ['a body that is no object', null, 200],
  ])('%s is UNAVAILABLE', async (_name, body, status) => {
    answering(body, status);
    await expect(readGatewayAppKeyRunDebit(42, bound)).rejects.toBeInstanceOf(
      GatewayAppKeyUnavailableError,
    );
  });

  it('a network failure is UNAVAILABLE', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(readGatewayAppKeyRunDebit(42, bound)).rejects.toBeInstanceOf(
      GatewayAppKeyUnavailableError,
    );
  });
});
