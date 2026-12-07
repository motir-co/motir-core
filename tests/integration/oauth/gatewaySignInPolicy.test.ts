import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Who may sign in to the gateway's website (Story MOTIR-12632 · Subtask
// MOTIR-12641), against the real auth route, the real provider and the real
// database. A suspended person goes back to the website with the reason; one a
// two-factor rule holds goes to set-up first; and the website's code exchange
// and renewal are refused with the reason for either — but only to a caller that
// proves the website's secret. The two-factor RULE is its own service's
// (`twoFactorPolicyService`, tested there), so the held cases ask it to hold one
// person and delegate everyone else to the real one.
vi.hoisted(() => {
  process.env['E2E_DISABLE_RATE_LIMIT'] = '1';
});

const { db } = await import('@/lib/db');
const { adminDb } = await import('../../helpers/adminDb');
const { truncateAuthTables, truncateRateLimitCounters } = await import('../../helpers/db');
const { twoFactorPolicyService } = await import('@/lib/services/twoFactorPolicyService');
const { UserNotFoundError } = await import('@/lib/users/errors');
const { GATEWAY_SITE_CLIENT_SECRET_ENV, GATEWAY_SITE_ORIGIN_ENV } =
  await import('@/lib/oauth/gatewaySiteClient');
const { GATEWAY_SITE_CLIENT_ID, authorizationServerIssuer, gatewayResourceUrl } =
  await import('@/lib/oauth/config');
const { GATEWAY_AUTHORIZE_PATH } = await import('@/lib/oauth/gatewaySignInReturn');
const { authOptions } = await import('@/lib/auth');
const { GET, POST } = await import('@/app/api/auth/[...all]/route');
const { AUTH, BASE, freshIp, location, pkce, signIn } = await import('../../helpers/oauthFlow');
const { TEST_PASSWORD } = await import('../../fixtures/userFixtures');
const { RATE_LIMIT_DISABLE_ENV } = await import('@/lib/rateLimit/limiter');
const { enforceAuthRateLimit } = await import('@/lib/rateLimit/authGuard');
const { __resetSharedRateLimitStoreForTest } = await import('@/lib/rateLimit/store');
const { pinSharedRateLimitStoreDeadline } = await import('../../helpers/rateLimitStore');
const { ALIGNED_HEADROOM_MS, ALIGNED_WINDOW_MS, waitForWindowHeadroom } =
  await import('../../helpers/rateLimitWindow');

const GATEWAY_ORIGIN = 'https://gateway.example';
const GATEWAY_CALLBACK = `${GATEWAY_ORIGIN}/auth/motir/callback`;
const SECRET = 'gateway-secret-0123456789abcdef0123456789';

const savedEnv = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};
function setEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const realResolve = twoFactorPolicyService.resolveRequirement.bind(twoFactorPolicyService);
const held = new Set<string>();

beforeEach(async () => {
  await truncateAuthTables();
  setEnv(GATEWAY_SITE_CLIENT_SECRET_ENV, SECRET);
  setEnv(GATEWAY_SITE_ORIGIN_ENV, GATEWAY_ORIGIN);
  held.clear();
  vi.spyOn(twoFactorPolicyService, 'resolveRequirement').mockImplementation(async (userId) =>
    held.has(userId)
      ? {
          required: true,
          compliant: false,
          mandatedBy: { tier: 'organization', id: 'org_x', name: 'Acme' },
        }
      : realResolve(userId),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  setEnv(GATEWAY_SITE_CLIENT_SECRET_ENV, savedEnv.secret);
  setEnv(GATEWAY_SITE_ORIGIN_ENV, savedEnv.origin);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── helpers ──────────────────────────────────────────────────────────────────

function gatewayQuery(challenge = pkce().challenge): URLSearchParams {
  return new URLSearchParams({
    response_type: 'code',
    client_id: GATEWAY_SITE_CLIENT_ID,
    redirect_uri: GATEWAY_CALLBACK,
    state: 'gw-state',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: gatewayResourceUrl(),
  });
}

function authorizeGet(query: URLSearchParams, cookie?: string): Promise<Response> {
  return GET(
    new Request(`${AUTH}/oauth2/authorize?${query.toString()}`, {
      headers: cookie ? { cookie } : {},
    }),
  );
}

function basic(clientId: string, secret: string): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString('base64')}`;
}

function gatewayToken(
  form: Array<[string, string]>,
  secret: string | null = SECRET,
  path = 'token',
  ip = freshIp(),
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    'x-forwarded-for': ip,
  };
  if (secret !== null) headers['authorization'] = basic(GATEWAY_SITE_CLIENT_ID, secret);
  return POST(
    new Request(`${AUTH}/oauth2/${path}`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(form).toString(),
    }),
  );
}

async function gatewayCode() {
  const keys = pkce();
  const session = await signIn();
  const back = location(await authorizeGet(gatewayQuery(keys.challenge), session.cookie));
  const code = back.searchParams.get('code');
  expect(code, back.toString()).toBeTruthy();
  return { code: code!, keys, ...session };
}

function exchange(code: string, verifier: string, secret: string | null = SECRET) {
  return gatewayToken(
    [
      ['grant_type', 'authorization_code'],
      ['code', code],
      ['redirect_uri', GATEWAY_CALLBACK],
      ['code_verifier', verifier],
      ...(secret === null
        ? ([['client_id', GATEWAY_SITE_CLIENT_ID]] as Array<[string, string]>)
        : []),
    ],
    secret,
  );
}

function refresh(refreshToken: string, secret: string | null = SECRET) {
  return gatewayToken(
    [
      ['grant_type', 'refresh_token'],
      ['refresh_token', refreshToken],
    ],
    secret,
  );
}

async function bodyOf(res: Response) {
  return (await res.json().catch(() => ({}))) as {
    error?: string;
    error_description?: string;
    refresh_token?: string;
    access_token?: string;
    redirect?: boolean;
    url?: string;
  };
}

async function suspend(userId: string) {
  // The stamp alone: `setSuspended` also deletes sessions, which would hide the
  // policy behind the provider's own "no session" answer.
  await adminDb.user.update({ where: { id: userId }, data: { suspendedAt: new Date() } });
}

async function unsuspend(userId: string) {
  await adminDb.user.update({ where: { id: userId }, data: { suspendedAt: null } });
}

function codeRows() {
  return adminDb.verification.count({ where: { value: { contains: 'authorization_code' } } });
}

// ── authorize ────────────────────────────────────────────────────────────────

describe('a suspended person at authorize', () => {
  it('goes back to the gateway with account_suspended and its state, and no code is stored', async () => {
    const { cookie, user } = await signIn();
    await suspend(user.id);
    const before = await codeRows();
    const back = location(await authorizeGet(gatewayQuery(), cookie));
    expect(`${back.origin}${back.pathname}`).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('error')).toBe('account_suspended');
    expect(back.searchParams.get('state')).toBe('gw-state');
    expect(back.searchParams.get('iss')).toBe(authorizationServerIssuer());
    expect(back.searchParams.get('code')).toBeNull();
    expect(await codeRows()).toBe(before);
  });

  it('a POSTed authorize (form body) is read the same way', async () => {
    const { cookie, user } = await signIn();
    await suspend(user.id);
    const res = await POST(
      new Request(`${AUTH}/oauth2/authorize`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': freshIp(),
          origin: BASE,
        },
        body: gatewayQuery().toString(),
      }),
    );
    const at = res.headers.get('location') ?? (await bodyOf(res)).url;
    expect(at, `status ${res.status}`).toBeTruthy();
    const back = new URL(at!);
    expect(back.searchParams.get('error')).toBe('account_suspended');
    expect(back.searchParams.get('code')).toBeNull();
  });

  it('a browser fetch is answered with the address to follow, not a 302', async () => {
    const { cookie, user } = await signIn();
    await suspend(user.id);
    const res = await GET(
      new Request(`${AUTH}/oauth2/authorize?${gatewayQuery().toString()}`, {
        headers: { cookie, 'sec-fetch-mode': 'cors' },
      }),
    );
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.redirect).toBe(true);
    expect(new URL(body.url!).searchParams.get('error')).toBe('account_suspended');
  });

  it('touches no other client: a suspended person on an MCP client is the provider’s business', async () => {
    const { cookie, user } = await signIn();
    await suspend(user.id);
    const query = gatewayQuery();
    query.set('client_id', 'not-the-gateway');
    const res = await authorizeGet(query, cookie);
    const at = res.headers.get('location') ?? '';
    expect(at).not.toContain('account_suspended');
  });

  it('leaves the gateway untouched while it is not configured', async () => {
    const { cookie, user } = await signIn();
    await suspend(user.id);
    setEnv(GATEWAY_SITE_CLIENT_SECRET_ENV, undefined);
    const res = await authorizeGet(gatewayQuery(), cookie);
    expect(res.headers.get('location') ?? '').not.toContain('account_suspended');
  });
});

describe('a person a two-factor rule holds, at authorize', () => {
  it('goes to set-up first, carrying the whole request back, and no code is stored', async () => {
    const { cookie, user } = await signIn();
    held.add(user.id);
    const before = await codeRows();
    const query = gatewayQuery();
    const to = location(await authorizeGet(query, cookie));
    expect(to.pathname).toBe('/two-factor-required');
    const next = to.searchParams.get('next')!;
    expect(next.startsWith(`${GATEWAY_AUTHORIZE_PATH}?`)).toBe(true);
    const carried = new URLSearchParams(next.split('?')[1]);
    for (const [name, value] of query) expect(carried.get(name), name).toBe(value);
    expect(await codeRows()).toBe(before);
  });

  it('once set up, the carried request issues the code', async () => {
    const { cookie, user } = await signIn();
    held.add(user.id);
    const to = location(await authorizeGet(gatewayQuery(), cookie));
    held.delete(user.id);
    const back = location(
      await GET(new Request(`${BASE}${to.searchParams.get('next')}`, { headers: { cookie } })),
    );
    expect(`${back.origin}${back.pathname}`).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('code')).toBeTruthy();
  });

  it('is caught on the provider’s own resume straight after sign-in', async () => {
    const { user } = await signIn();
    held.add(user.id);
    const toSignIn = location(await authorizeGet(gatewayQuery()));
    expect(toSignIn.pathname).toBe('/sign-in');
    const res = await POST(
      new Request(`${AUTH}/sign-in/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: BASE,
          'sec-fetch-mode': 'cors',
          'x-forwarded-for': freshIp(),
        },
        body: JSON.stringify({
          email: user.email,
          password: TEST_PASSWORD,
          oauth_query: toSignIn.searchParams.toString(),
        }),
      }),
    );
    const body = await bodyOf(res);
    expect(body.url, JSON.stringify(body)).toBeTruthy();
    expect(new URL(body.url!, BASE).pathname).toBe('/two-factor-required');
  });
});

// ── exchange and renewal ─────────────────────────────────────────────────────

describe('the gateway’s code exchange and renewal', () => {
  it('a code issued before a suspension is refused with account_suspended', async () => {
    const { code, keys, user } = await gatewayCode();
    await suspend(user.id);
    const res = await exchange(code, keys.verifier);
    expect(res.status).toBe(400);
    expect(await bodyOf(res)).toMatchObject({
      error: 'invalid_grant',
      error_description: 'account_suspended',
    });
  });

  it('a code issued before a two-factor rule is refused with two_factor_required', async () => {
    const { code, keys, user } = await gatewayCode();
    held.add(user.id);
    const res = await exchange(code, keys.verifier);
    expect(await bodyOf(res)).toMatchObject({
      error: 'invalid_grant',
      error_description: 'two_factor_required',
    });
  });

  it('suspended AND held is told account_suspended', async () => {
    const { code, keys, user } = await gatewayCode();
    held.add(user.id);
    await suspend(user.id);
    expect((await bodyOf(await exchange(code, keys.verifier))).error_description).toBe(
      'account_suspended',
    );
  });

  it('a refused renewal changes nothing: once lifted, the same refresh token renews', async () => {
    const { code, keys, user } = await gatewayCode();
    const tokens = await bodyOf(await exchange(code, keys.verifier));
    expect(tokens.refresh_token).toBeTruthy();

    await suspend(user.id);
    const refused = await refresh(tokens.refresh_token!);
    expect(await bodyOf(refused)).toMatchObject({
      error: 'invalid_grant',
      error_description: 'account_suspended',
    });

    await unsuspend(user.id);
    held.add(user.id);
    expect((await bodyOf(await refresh(tokens.refresh_token!))).error_description).toBe(
      'two_factor_required',
    );

    held.delete(user.id);
    const renewed = await refresh(tokens.refresh_token!);
    expect(renewed.status, await renewed.clone().text()).toBe(200);
    expect((await bodyOf(renewed)).access_token).toBeTruthy();
  });

  it('⚠️ an unproven caller never learns why: a wrong secret gets the provider’s own answer', async () => {
    const { code, keys, user } = await gatewayCode();
    await suspend(user.id);
    for (const secret of ['wrong-secret', null]) {
      const body = await bodyOf(await exchange(code, keys.verifier, secret));
      expect(body.error_description, String(secret)).not.toBe('account_suspended');
      expect(JSON.stringify(body)).not.toContain('suspended');
    }
  });

  it('unknown grants and other grant types are left to the provider', async () => {
    const { user } = await signIn();
    await suspend(user.id);
    for (const form of [
      [
        ['grant_type', 'authorization_code'],
        ['code', 'nope'],
        ['code_verifier', 'x'],
      ],
      [['grant_type', 'authorization_code']],
      [
        ['grant_type', 'refresh_token'],
        ['refresh_token', 'nope'],
      ],
      [['grant_type', 'refresh_token']],
      [['grant_type', 'client_credentials']],
    ] as Array<Array<[string, string]>>) {
      const body = await bodyOf(await gatewayToken(form));
      expect(body.error_description ?? '', JSON.stringify(form)).not.toMatch(
        /account_suspended|two_factor_required/,
      );
    }
  });

  it('a person who no longer exists is left to the provider', async () => {
    const { code, keys, user } = await gatewayCode();
    await adminDb.session.deleteMany({ where: { userId: user.id } });
    await adminDb.user.delete({ where: { id: user.id } });
    const body = await bodyOf(await exchange(code, keys.verifier));
    expect(body.error_description ?? '').not.toMatch(/account_suspended|two_factor_required/);
  });
});

describe('grants the policy does not read as the gateway’s, left to the provider', () => {
  const REASONS = /account_suspended|two_factor_required/;

  async function storedCodeRow(userId: string) {
    const row = await adminDb.verification.findFirst({
      where: { value: { contains: userId } },
      orderBy: { createdAt: 'desc' },
    });
    expect(row).toBeTruthy();
    return row!;
  }

  it('an expired, unreadable, foreign or non-code row is not the gateway’s', async () => {
    const tamper: Array<(value: string) => { value?: string; expiresAt?: Date }> = [
      () => ({ expiresAt: new Date(Date.now() - 60_000) }),
      () => ({ value: '{not json' }),
      (v) => ({ value: v.replace('"authorization_code"', '"something_else"') }),
      (v) => ({ value: v.replaceAll(`"${GATEWAY_SITE_CLIENT_ID}"`, '"another-client"') }),
    ];
    for (const [i, change] of tamper.entries()) {
      const { code, keys, user } = await gatewayCode();
      await suspend(user.id);
      const row = await storedCodeRow(user.id);
      await adminDb.verification.update({ where: { id: row.id }, data: change(row.value) });
      const body = await bodyOf(await exchange(code, keys.verifier));
      expect(body.error_description ?? '', `case ${i}`).not.toMatch(REASONS);
    }
  });

  it('a revoked or expired refresh token is not the gateway’s', async () => {
    for (const data of [{ revoked: new Date() }, { expiresAt: new Date(Date.now() - 60_000) }]) {
      const { code, keys, user } = await gatewayCode();
      const tokens = await bodyOf(await exchange(code, keys.verifier));
      await adminDb.oauthRefreshToken.updateMany({ where: { userId: user.id }, data });
      await suspend(user.id);
      const body = await bodyOf(await refresh(tokens.refresh_token!));
      expect(body.error_description ?? '', JSON.stringify(data)).not.toMatch(REASONS);
    }
  });

  it('a proof in the form body (client_secret_post) is a proof too', async () => {
    const { code, keys, user } = await gatewayCode();
    await suspend(user.id);
    const res = await gatewayToken(
      [
        ['grant_type', 'authorization_code'],
        ['code', code],
        ['redirect_uri', GATEWAY_CALLBACK],
        ['code_verifier', keys.verifier],
        ['client_id', GATEWAY_SITE_CLIENT_ID],
        ['client_secret', SECRET],
      ],
      null,
    );
    expect((await bodyOf(res)).error_description).toBe('account_suspended');
  });

  it('a suspended authorize naming no callback is left to the provider', async () => {
    const { cookie, user } = await signIn();
    await suspend(user.id);
    const query = gatewayQuery();
    query.delete('redirect_uri');
    const res = await authorizeGet(query, cookie);
    expect(res.headers.get('location') ?? '').not.toContain('account_suspended');
  });
});

describe('when the person cannot be read', () => {
  it('a person the two-factor rule cannot find is left to the provider', async () => {
    const { code, keys, user } = await gatewayCode();
    vi.mocked(twoFactorPolicyService.resolveRequirement).mockImplementation(async () => {
      throw new UserNotFoundError(user.id);
    });
    const body = await bodyOf(await exchange(code, keys.verifier));
    expect(body.error_description ?? '').not.toMatch(/account_suspended|two_factor_required/);
  });

  it('⚠️ a read that fails gives no token', async () => {
    const { code, keys } = await gatewayCode();
    vi.mocked(twoFactorPolicyService.resolveRequirement).mockRejectedValue(new Error('db down'));
    const res = await exchange(code, keys.verifier).catch(() => null);
    if (res) {
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect((await bodyOf(res)).access_token).toBeUndefined();
    }
  });
});

// ── the website's rate shares ────────────────────────────────────────────────

const BUDGETS = [
  'MOTIR_OAUTH_TOKEN_RATE_LIMIT',
  'MOTIR_GATEWAY_TOKEN_RATE_LIMIT',
  'MOTIR_GATEWAY_REVOKE_RATE_LIMIT',
] as const;

describe('the gateway website’s own shares', () => {
  beforeEach(async () => {
    await truncateRateLimitCounters();
    __resetSharedRateLimitStoreForTest();
    pinSharedRateLimitStoreDeadline();
    delete process.env[RATE_LIMIT_DISABLE_ENV];
    // Every budget these cases spend more than once runs on the short aligned
    // window, and each case starts with headroom left in it, so a counter is
    // never reset between the calls a case expects to be counted together.
    for (const name of BUDGETS) process.env[`${name}_WINDOW_MS`] = String(ALIGNED_WINDOW_MS);
    await waitForWindowHeadroom(ALIGNED_WINDOW_MS, ALIGNED_HEADROOM_MS);
  });
  afterEach(() => {
    process.env[RATE_LIMIT_DISABLE_ENV] = '1';
    for (const name of BUDGETS) {
      delete process.env[name];
      delete process.env[`${name}_WINDOW_MS`];
    }
  });

  const bogusRefresh: Array<[string, string]> = [
    ['grant_type', 'refresh_token'],
    ['refresh_token', 'nope'],
  ];

  it('a proven website is not counted against its address', async () => {
    process.env['MOTIR_OAUTH_TOKEN_RATE_LIMIT'] = '2';
    const ip = '203.0.113.120';
    for (let i = 0; i < 5; i += 1) {
      expect((await gatewayToken(bogusRefresh, SECRET, 'token', ip)).status).not.toBe(429);
    }
  });

  it('at the defaults, 300 proven exchanges and 300 proven revokes from one address pass, beside a flood', async () => {
    const ip = '203.0.113.130';
    const proven = (path: string, id = GATEWAY_SITE_CLIENT_ID, secret = SECRET, from = ip) =>
      new Request(`${AUTH}/oauth2/${path}`, {
        method: 'POST',
        headers: { authorization: basic(id, secret), 'x-forwarded-for': from },
      });
    // A flood from elsewhere, naming the gateway with a wrong secret, first.
    for (let i = 0; i < 350; i += 1) {
      await enforceAuthRateLimit(proven('token', GATEWAY_SITE_CLIENT_ID, 'wrong', '198.51.100.9'));
    }
    for (const path of ['token', 'revoke']) {
      const answers = await Promise.all(
        Array.from({ length: 300 }, () => enforceAuthRateLimit(proven(path))),
      );
      expect(
        answers.filter((r) => r !== null),
        path,
      ).toHaveLength(0);
    }
  });

  it('a wrong secret is counted against the address like any caller', async () => {
    process.env['MOTIR_OAUTH_TOKEN_RATE_LIMIT'] = '2';
    const ip = '203.0.113.121';
    expect((await gatewayToken(bogusRefresh, 'wrong', 'token', ip)).status).not.toBe(429);
    expect((await gatewayToken(bogusRefresh, 'wrong', 'token', ip)).status).not.toBe(429);
    expect((await gatewayToken(bogusRefresh, 'wrong', 'token', ip)).status).toBe(429);
  });

  it('the token share refuses past its own budget, whatever the address', async () => {
    process.env['MOTIR_GATEWAY_TOKEN_RATE_LIMIT'] = '2';
    expect((await gatewayToken(bogusRefresh)).status).not.toBe(429);
    expect((await gatewayToken(bogusRefresh)).status).not.toBe(429);
    const refused = await gatewayToken(bogusRefresh);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
  });

  it('revoke has a share of its own', async () => {
    process.env['MOTIR_GATEWAY_REVOKE_RATE_LIMIT'] = '1';
    const revoke: Array<[string, string]> = [['token', 'nope']];
    expect((await gatewayToken(revoke, SECRET, 'revoke')).status).not.toBe(429);
    expect((await gatewayToken(revoke, SECRET, 'revoke')).status).toBe(429);
    // Unproven revoke is not limited here at all (it needs a live token).
    for (let i = 0; i < 3; i += 1) {
      expect((await gatewayToken(revoke, 'wrong', 'revoke')).status).not.toBe(429);
    }
  });

  it('Better-Auth’s per-address rule lets the proven website through and keeps it for others', async () => {
    const rules = authOptions.rateLimit?.customRules ?? {};
    const current = { window: 10, max: 100 };
    for (const path of ['/oauth2/token', '/oauth2/revoke']) {
      const rule = rules[path] as (req: Request, c: typeof current) => Promise<unknown>;
      const proven = new Request(`${AUTH}${path}`, {
        method: 'POST',
        headers: { authorization: basic(GATEWAY_SITE_CLIENT_ID, SECRET) },
      });
      const other = new Request(`${AUTH}${path}`, {
        method: 'POST',
        headers: { authorization: basic(GATEWAY_SITE_CLIENT_ID, 'wrong') },
      });
      expect(await rule(proven, current), path).toBe(false);
      expect(await rule(other, current), path).toEqual(current);
    }
  });
});
