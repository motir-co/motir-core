import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listSelfServeKeys,
  mintSelfServeKey,
  revokeSelfServeKey,
  revokeSelfServeKeysForOrg,
  selfServeKeyLimitsProblem,
} from '@/lib/gateway/selfServeKeyClient';
import {
  GatewayAppKeyError,
  GatewayRunKeyError,
  GatewaySelfServeKeyConfigError,
  GatewaySelfServeKeyError,
  GatewaySelfServeKeyInvalidInputError,
  GatewaySelfServeKeyRefusedError,
  GatewaySelfServeKeyUnavailableError,
} from '@/lib/gateway/errors';
import * as runKeyClient from '@/lib/gateway/runKeyClient';
import { GATEWAY_RUN_KEY_TIMEOUT_MS } from '@/lib/gateway/runKeyClient';

// THE SELF-SERVE KEY CLIENT (MOTIR-12937) against motir-gateway's
// `/api/motir/selfserve-keys` contract (`controller/motir_selfserve_key.go`). The
// gateway is an external service across the open-core boundary, so `fetch` is the
// seam stubbed here, as the app-key client's tests do.

const GATEWAY = 'https://gateway.test';
const SECRET = 'selfserve-key-mint-secret-of-enough-length';
const EXPIRES = new Date('2026-12-31T00:00:00.000Z');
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
      key: 'sk-selfserve-1',
      keyId: 42,
      prefix: 'sk-selfs',
      coreOrganizationId: 'org_1',
      name: 'ci key',
      expiresAt: EXPIRES_S,
      quotaUsd: 1.25,
      models: ['qwen3-max'],
      lane: 'selfserve',
      ...overrides,
    },
    201,
  );
}

const MINT = {
  coreOrganizationId: 'org_1',
  name: 'ci key',
  expiresAt: EXPIRES,
  quotaUsd: 1.25,
  models: ['qwen3-max'],
};

function lastCall(fetchMock: ReturnType<typeof vi.fn>): [string, RequestInit] {
  return fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
}

beforeEach(() => {
  vi.stubEnv('MOTIR_GATEWAY_URL', `${GATEWAY}/`);
  vi.stubEnv('MOTIR_SELFSERVE_KEY_MINT_SECRET', SECRET);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the request shape', () => {
  it('mints with POST, the self-serve bearer, JSON, expiresAt in unix seconds and the dollar quota unchanged', async () => {
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);

    await expect(mintSelfServeKey(MINT)).resolves.toEqual({
      key: 'sk-selfserve-1',
      keyId: 42,
      prefix: 'sk-selfs',
      coreOrganizationId: 'org_1',
      name: 'ci key',
      expiresAt: new Date(EXPIRES_S * 1000),
      quotaUsd: 1.25,
      models: ['qwen3-max'],
      lane: 'selfserve',
    });
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/selfserve-keys`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: `Bearer ${SECRET}`,
      'content-type': 'application/json',
    });
    expect(JSON.parse(String(init.body))).toEqual({
      coreOrganizationId: 'org_1',
      name: 'ci key',
      expiresAt: EXPIRES_S,
      quotaUsd: 1.25,
      models: ['qwen3-max'],
    });
  });

  it('a mint given an org and a name only sends no expiry, no quota and no allow-list', async () => {
    const fetchMock = vi.fn(async () =>
      minted({ expiresAt: -1, quotaUsd: null, models: null, name: 'plain' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      mintSelfServeKey({ coreOrganizationId: 'org_1', name: 'plain' }),
    ).resolves.toMatchObject({ expiresAt: null, quotaUsd: null, models: null, name: 'plain' });
    expect(JSON.parse(String(lastCall(fetchMock)[1].body))).toEqual({
      coreOrganizationId: 'org_1',
      name: 'plain',
      expiresAt: 0,
      quotaUsd: null,
      models: null,
    });
  });

  it('lists with GET on the url-encoded org id and carries each entry without a secret', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        coreOrganizationId: 'org 1/&x',
        keys: [
          {
            keyId: 7,
            name: 'a',
            prefix: 'sk-a',
            status: 'active',
            createdAt: 1_790_000_000,
            lastUsedAt: 1_790_000_100,
            expiresAt: -1,
            quotaUsd: 0.5,
            models: ['m1', 'm2'],
          },
          {
            keyId: 8,
            name: 'b',
            prefix: 'sk-b',
            status: 'frozen-by-a-future-rule',
            createdAt: 1_790_000_000,
            lastUsedAt: 0,
            expiresAt: EXPIRES_S,
            quotaUsd: null,
            models: [],
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const list = await listSelfServeKeys('org 1/&x');
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/selfserve-keys?coreOrganizationId=org+1%2F%26x`);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Authorization: `Bearer ${SECRET}` });
    expect(list).toEqual({
      coreOrganizationId: 'org 1/&x',
      keys: [
        {
          keyId: 7,
          name: 'a',
          prefix: 'sk-a',
          status: 'active',
          createdAt: new Date(1_790_000_000 * 1000),
          lastUsedAt: new Date(1_790_000_100 * 1000),
          expiresAt: null,
          quotaUsd: 0.5,
          models: ['m1', 'm2'],
        },
        {
          keyId: 8,
          name: 'b',
          prefix: 'sk-b',
          status: 'frozen-by-a-future-rule',
          createdAt: new Date(1_790_000_000 * 1000),
          lastUsedAt: null,
          expiresAt: new Date(EXPIRES_S * 1000),
          quotaUsd: null,
          models: null,
        },
      ],
    });
    expect(JSON.stringify(list)).not.toContain('sk-selfserve');
  });

  it('an org with no keys lists an empty array, and an entry short of optional fields reads blank', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(json({ coreOrganizationId: 'org_1', keys: [] }))
        .mockResolvedValueOnce(json({ keys: [{ keyId: 9, status: 'revoked' }] })),
    );
    await expect(listSelfServeKeys('org_1')).resolves.toEqual({
      coreOrganizationId: 'org_1',
      keys: [],
    });
    await expect(listSelfServeKeys('org_1')).resolves.toMatchObject({
      coreOrganizationId: 'org_1',
      keys: [{ keyId: 9, name: '', prefix: '', status: 'revoked', models: null }],
    });
  });

  it('revokes one key with DELETE on its keyId, and an org with DELETE on its url-encoded id', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ keyId: 42, revoked: 1 }))
      .mockResolvedValueOnce(json({ coreOrganizationId: 'org 1/&x', revoked: 2 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(revokeSelfServeKey(42)).resolves.toEqual({ keyId: 42, revoked: 1 });
    let [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/selfserve-keys/42`);
    expect(init.method).toBe('DELETE');
    expect(init.headers).toEqual({ Authorization: `Bearer ${SECRET}` });

    await expect(revokeSelfServeKeysForOrg('org 1/&x')).resolves.toEqual({
      coreOrganizationId: 'org 1/&x',
      revoked: 2,
    });
    [url, init] = lastCall(fetchMock);
    expect(url).toBe(`${GATEWAY}/api/motir/selfserve-keys?coreOrganizationId=org+1%2F%26x`);
    expect(new URL(url).searchParams.get('coreOrganizationId')).toBe('org 1/&x');
    expect(init.method).toBe('DELETE');
  });

  it('reads the secret at call time, and sends no other credential', async () => {
    vi.stubEnv('MOTIR_APP_KEY_MINT_SECRET', 'app-secret-must-never-be-sent');
    vi.stubEnv('MOTIR_RUN_KEY_MINT_SECRET', 'run-secret-must-never-be-sent');
    const fetchMock = vi.fn(async () => json({ keyId: 1, revoked: 1 }));
    vi.stubGlobal('fetch', fetchMock);
    await revokeSelfServeKey(1);
    expect(lastCall(fetchMock)[1].headers).toEqual({ Authorization: `Bearer ${SECRET}` });
    vi.stubEnv('MOTIR_SELFSERVE_KEY_MINT_SECRET', 'rotated-secret-value');
    await revokeSelfServeKey(1);
    expect(lastCall(fetchMock)[1].headers).toEqual({
      Authorization: 'Bearer rotated-secret-value',
    });
  });
});

describe('input the gateway would refuse is refused first, and sends nothing', () => {
  it.each([
    ['a blank name', { name: '   ' }],
    ['a 31-character name', { name: 'x'.repeat(31) }],
    ['a blank org id', { coreOrganizationId: ' ' }],
    ['a zero quota', { quotaUsd: 0 }],
    ['a negative quota', { quotaUsd: -1 }],
    ['a NaN quota', { quotaUsd: Number.NaN }],
    ['a quota with seven fractional digits', { quotaUsd: 0.1234567 }],
    ['a quota in exponent form', { quotaUsd: 1e-7 }],
    ["a model ''", { models: [''] }],
    ["a model 'a,b'", { models: ['qwen3-max', 'a,b'] }],
  ])('a mint with %s', async (_name, overrides) => {
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);
    await expect(mintSelfServeKey({ ...MINT, ...overrides })).rejects.toBeInstanceOf(
      GatewaySelfServeKeyInvalidInputError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a revoke of key 0', () => revokeSelfServeKey(0)],
    ['a revoke of key -3', () => revokeSelfServeKey(-3)],
    ['a revoke of key 1.5', () => revokeSelfServeKey(1.5)],
    ['a revoke past the safe integers', () => revokeSelfServeKey(Number.MAX_SAFE_INTEGER + 1)],
    ['a list with a blank org', () => listSelfServeKeys('')],
    ['an org revoke with a blank org', () => revokeSelfServeKeysForOrg('  ')],
  ])('%s, before the deployment config is read', async (_name, call) => {
    vi.stubEnv('MOTIR_SELFSERVE_KEY_MINT_SECRET', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(call()).rejects.toBeInstanceOf(GatewaySelfServeKeyInvalidInputError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a limit-free mint, a 0.000001 quota and a whole-dollar quota', () => {
    expect(selfServeKeyLimitsProblem(undefined, undefined)).toBeNull();
    expect(selfServeKeyLimitsProblem(null, null)).toBeNull();
    expect(selfServeKeyLimitsProblem(0.000001, ['m'])).toBeNull();
    expect(selfServeKeyLimitsProblem(25, [])).toBeNull();
  });
});

describe('fail closed', () => {
  const calls = [
    () => mintSelfServeKey(MINT),
    () => listSelfServeKeys('org_1'),
    () => revokeSelfServeKey(42),
    () => revokeSelfServeKeysForOrg('org_1'),
  ];

  it.each([
    ['the gateway url unset', { MOTIR_GATEWAY_URL: '' }],
    ['the self-serve secret unset', { MOTIR_SELFSERVE_KEY_MINT_SECRET: '' }],
    ['the self-serve secret blank', { MOTIR_SELFSERVE_KEY_MINT_SECRET: '   ' }],
    [
      'only the app-key secret set',
      { MOTIR_SELFSERVE_KEY_MINT_SECRET: '', MOTIR_APP_KEY_MINT_SECRET: SECRET },
    ],
    [
      'only the run-key secret set',
      { MOTIR_SELFSERVE_KEY_MINT_SECRET: '', MOTIR_RUN_KEY_MINT_SECRET: SECRET },
    ],
  ])('throws a config error and sends nothing with %s', async (_name, env) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const fetchMock = vi.fn(async () => minted());
    vi.stubGlobal('fetch', fetchMock);
    for (const call of calls) {
      await expect(call()).rejects.toBeInstanceOf(GatewaySelfServeKeyConfigError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a gateway url carrying /v1 as a config error and sends nothing', async () => {
    vi.stubEnv('MOTIR_GATEWAY_URL', `${GATEWAY}/v1/`);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(mintSelfServeKey(MINT)).rejects.toBeInstanceOf(GatewaySelfServeKeyConfigError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes on a failure of the origin read that is not a config error unchanged', async () => {
    const surprise = new RangeError('surprise');
    vi.spyOn(runKeyClient, 'gatewayBaseUrl').mockImplementation(() => {
      throw surprise;
    });
    vi.stubGlobal('fetch', vi.fn());
    await expect(mintSelfServeKey(MINT)).rejects.toBe(surprise);
  });
});

describe('refusals and unavailability', () => {
  it.each([
    [400, 'invalid_selfserve_key_request'],
    [401, 'selfserve_key_unauthorized'],
    [409, 'selfserve_key_cap_reached'],
    [503, 'selfserve_keys_not_configured'],
  ])('a %i with the gateway JSON refusal is REFUSED with its code', async (status, code) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: { code, message: 'no: cap of 10 live keys' } }, status)),
    );
    const err = await mintSelfServeKey(MINT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewaySelfServeKeyRefusedError);
    expect(err).toMatchObject({ status, code, message: 'no: cap of 10 live keys' });
  });

  it('a 4xx with no JSON body is refused as unknown', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 404, statusText: 'Not Found' })),
    );
    await expect(revokeSelfServeKey(1)).rejects.toMatchObject({
      status: 404,
      code: 'unknown',
      message: 'Not Found',
    });
  });

  it.each([
    ['a 500', () => json({ error: { code: 'selfserve_keys_not_listed', message: 'db' } }, 500)],
    ['a 503 with a non-JSON body', () => new Response('<html>bad gateway</html>', { status: 503 })],
    ['a 502 with no status text', () => new Response(null, { status: 502 })],
  ])('%s is UNAVAILABLE, never a refusal', async (_name, respond) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond()),
    );
    const err = await listSelfServeKeys('org_1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewaySelfServeKeyUnavailableError);
    expect(err).not.toBeInstanceOf(GatewaySelfServeKeyRefusedError);
  });

  it('a network failure is UNAVAILABLE', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(mintSelfServeKey(MINT)).rejects.toThrow(
      new GatewaySelfServeKeyUnavailableError('fetch failed'),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw 'boom';
      }),
    );
    await expect(revokeSelfServeKey(1)).rejects.toBeInstanceOf(GatewaySelfServeKeyUnavailableError);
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
    const pending = mintSelfServeKey(MINT).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(GATEWAY_RUN_KEY_TIMEOUT_MS);
    const err = await pending;
    expect(err).toBeInstanceOf(GatewaySelfServeKeyUnavailableError);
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
    await expect(mintSelfServeKey(MINT)).rejects.toBeInstanceOf(
      GatewaySelfServeKeyUnavailableError,
    );
  });

  it.each([
    ['not JSON', () => new Response('ok', { status: 201 })],
    ['a JSON array', () => json([1], 201)],
  ])('a 201 that is %s is UNAVAILABLE', async (_name, respond) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond()),
    );
    await expect(mintSelfServeKey(MINT)).rejects.toBeInstanceOf(
      GatewaySelfServeKeyUnavailableError,
    );
  });

  it.each([
    ['no keys member', { coreOrganizationId: 'org_1' }],
    ['a key with no id', { keys: [{ status: 'active' }] }],
    ['a key with no status', { keys: [{ keyId: 1 }] }],
    ['a key that is not an object', { keys: [null] }],
  ])('a list answering %s is UNAVAILABLE, never an empty list', async (_name, body) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(body)),
    );
    await expect(listSelfServeKeys('org_1')).rejects.toBeInstanceOf(
      GatewaySelfServeKeyUnavailableError,
    );
  });
});

describe('answers', () => {
  it('a 201 missing optional fields falls back to the request and the selfserve lane', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ key: 'sk-x', keyId: 7 }, 201)),
    );
    await expect(mintSelfServeKey({ ...MINT, name: '  padded  ' })).resolves.toEqual({
      key: 'sk-x',
      keyId: 7,
      prefix: '',
      coreOrganizationId: 'org_1',
      name: 'padded',
      expiresAt: null,
      quotaUsd: null,
      models: null,
      lane: 'selfserve',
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
    await expect(revokeSelfServeKey(42)).resolves.toEqual({ keyId: 42, revoked: 0 });
    await expect(revokeSelfServeKeysForOrg('o')).resolves.toEqual({
      coreOrganizationId: 'o',
      revoked: 0,
    });
    await expect(revokeSelfServeKey(43)).resolves.toEqual({ keyId: 43, revoked: 0 });
  });
});

describe('the error family', () => {
  it('is distinct from the run-key and app-key families', () => {
    const errors = [
      new GatewaySelfServeKeyConfigError('c'),
      new GatewaySelfServeKeyRefusedError(400, 'x', 'm'),
      new GatewaySelfServeKeyUnavailableError('u'),
      new GatewaySelfServeKeyInvalidInputError('i'),
    ];
    for (const err of errors) {
      expect(err).toBeInstanceOf(GatewaySelfServeKeyError);
      expect(err).not.toBeInstanceOf(GatewayAppKeyError);
      expect(err).not.toBeInstanceOf(GatewayRunKeyError);
    }
    expect(errors.map((e) => e.name)).toEqual([
      'GatewaySelfServeKeyConfigError',
      'GatewaySelfServeKeyRefusedError',
      'GatewaySelfServeKeyUnavailableError',
      'GatewaySelfServeKeyInvalidInputError',
    ]);
  });
});
