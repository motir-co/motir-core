import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// "Continue with Motir" on the gateway's site (Story MOTIR-12632 · Subtask
// MOTIR-12640): the gateway site as a confidential, first-party OAuth client of
// Motir (`motir-gateway`), against the real auth route, the real provider and
// the real database. Nothing is mocked: the person's browser is the authorize GET
// with their session cookie, the gateway's server is the token POST with HTTP
// Basic client authentication.
vi.hoisted(() => {
  process.env['E2E_DISABLE_RATE_LIMIT'] = '1';
});

const { db } = await import('@/lib/db');
const { auth } = await import('@/lib/auth');
const { makeSignature } = await import('better-auth/crypto');
const { adminDb } = await import('../../helpers/adminDb');
const { truncateAuthTables } = await import('../../helpers/db');
const { verifyMcpToken } = await import('@/lib/mcp/auth');
const { oauthConnectionsService } = await import('@/lib/services/oauthConnectionsService');
const { OAuthConsentRequestInvalidError } = await import('@/lib/oauth/errors');
const { oauthAuthorizeNext } = await import('@/lib/oauth/authorizeReturn');
const { ensureGatewaySiteClient, GATEWAY_SITE_CLIENT_SECRET_ENV, GATEWAY_SITE_ORIGIN_ENV } =
  await import('@/lib/oauth/gatewaySiteClient');
const { GATEWAY_SITE_CLIENT_ID, gatewayResourceUrl, mcpResourceUrl } =
  await import('@/lib/oauth/config');
const meRoute = await import('@/app/api/v1/me/route');
const { GET, POST } = await import('@/app/api/auth/[...all]/route');
const {
  AUTH,
  BASE,
  CLAUDE_CALLBACK,
  authorize,
  exchange,
  connect,
  freshIp,
  location,
  pkce,
  registeredClientId,
  signIn,
  token,
} = await import('../../helpers/oauthFlow');

const GATEWAY_ORIGIN = 'https://gateway.example';
const GATEWAY_CALLBACK = `${GATEWAY_ORIGIN}/auth/motir/callback`;
const SECRET = 'gateway-secret-0123456789abcdef0123456789';

const savedEnv = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

function configure(secret: string | undefined, origin: string | undefined) {
  if (secret === undefined) delete process.env[GATEWAY_SITE_CLIENT_SECRET_ENV];
  else process.env[GATEWAY_SITE_CLIENT_SECRET_ENV] = secret;
  if (origin === undefined) delete process.env[GATEWAY_SITE_ORIGIN_ENV];
  else process.env[GATEWAY_SITE_ORIGIN_ENV] = origin;
}

beforeEach(async () => {
  await truncateAuthTables();
  configure(SECRET, GATEWAY_ORIGIN);
});

afterEach(() => {
  configure(savedEnv.secret, savedEnv.origin);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

interface GatewayAuthorize {
  challenge?: string | null;
  method?: string;
  resource?: string | string[] | null;
  redirectUri?: string;
  prompt?: string;
  scope?: string;
}

function gatewayQuery(p: GatewayAuthorize = {}): URLSearchParams {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: GATEWAY_SITE_CLIENT_ID,
    redirect_uri: p.redirectUri ?? GATEWAY_CALLBACK,
    state: 'gw-state',
  });
  if (p.challenge !== null) {
    q.set('code_challenge', p.challenge ?? pkce().challenge);
    q.set('code_challenge_method', p.method ?? 'S256');
  }
  const resources = p.resource === null ? [] : [p.resource ?? gatewayResourceUrl()].flat();
  for (const resource of resources) q.append('resource', resource);
  if (p.prompt) q.set('prompt', p.prompt);
  if (p.scope) q.set('scope', p.scope);
  return q;
}

async function gatewayAuthorize(p: GatewayAuthorize, cookie?: string): Promise<Response> {
  return GET(
    new Request(`${AUTH}/oauth2/authorize?${gatewayQuery(p).toString()}`, {
      headers: cookie ? { cookie } : {},
    }),
  );
}

function basic(clientId: string, secret: string): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString('base64')}`;
}

/** A token request from the gateway's server: Basic auth, a form body. */
async function gatewayToken(
  form: Array<[string, string]>,
  secret = SECRET,
  path = 'token',
): Promise<Response> {
  return POST(
    new Request(`${AUTH}/oauth2/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basic(GATEWAY_SITE_CLIENT_ID, secret),
        'x-forwarded-for': freshIp(),
      },
      body: new URLSearchParams(form).toString(),
    }),
  );
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

/** A signed-in person goes through authorize; return the code and their cookie. */
async function gatewayCode(keys = pkce(), cookie?: string) {
  const session = cookie ? { cookie } : await signIn();
  const back = location(await gatewayAuthorize({ challenge: keys.challenge }, session.cookie));
  expect(`${back.origin}${back.pathname}`).toBe(GATEWAY_CALLBACK);
  expect(back.searchParams.get('state')).toBe('gw-state');
  const code = back.searchParams.get('code');
  expect(code, back.toString()).toBeTruthy();
  return { code: code!, keys, cookie: session.cookie };
}

async function gatewayExchange(code: string, verifier: string, secret = SECRET) {
  return gatewayToken(
    [
      ['grant_type', 'authorization_code'],
      ['code', code],
      ['redirect_uri', GATEWAY_CALLBACK],
      ['code_verifier', verifier],
    ],
    secret,
  );
}

async function gatewayTokens(): Promise<Tokens & { cookie: string }> {
  const { code, keys, cookie } = await gatewayCode();
  const res = await gatewayExchange(code, keys.verifier);
  expect(res.status, await res.clone().text()).toBe(200);
  return { ...((await res.json()) as Tokens), cookie };
}

async function gatewayRefresh(
  refreshToken: string,
  secret = SECRET,
  extra: Array<[string, string]> = [],
) {
  return gatewayToken(
    [['grant_type', 'refresh_token'], ['refresh_token', refreshToken], ...extra],
    secret,
  );
}

async function errorOf(res: Response): Promise<string | undefined> {
  return ((await res.json().catch(() => ({}))) as { error?: string }).error;
}

describe('a person continuing with Motir', () => {
  it('signed in already: straight back to the gateway with a code — no consent, no workspace choice', async () => {
    const { code } = await gatewayCode();
    expect(code).toBeTruthy();
    // No connection, no consent row: the gateway's grants bind to nothing.
    expect(await adminDb.apiToken.count()).toBe(0);
    expect(await adminDb.oauthConsent.count()).toBe(0);
  });

  it('signed out: sent to sign in, and the way back restores the gateway resource', async () => {
    const keys = pkce();
    const to = location(await gatewayAuthorize({ challenge: keys.challenge }));
    expect(to.pathname).toBe('/sign-in');
    const next = oauthAuthorizeNext(to.searchParams);
    expect(next).toBeTruthy();
    const nextQuery = new URLSearchParams(next!.split('?')[1]);
    expect(nextQuery.get('resource')).toBe(gatewayResourceUrl());

    const { cookie } = await signIn();
    const back = location(await GET(new Request(`${BASE}${next}`, { headers: { cookie } })));
    expect(`${back.origin}${back.pathname}`).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('code')).toBeTruthy();
  });

  it('prompt=consent goes back to the gateway as invalid_request, with its state', async () => {
    const { cookie } = await signIn();
    const back = location(await gatewayAuthorize({ prompt: 'consent' }, cookie));
    expect(`${back.origin}${back.pathname}`).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('error')).toBe('invalid_request');
    expect(back.searchParams.get('state')).toBe('gw-state');
    expect(back.searchParams.get('code')).toBeNull();
  });

  it('no S256 challenge, or a plain one, gets no code', async () => {
    const { cookie } = await signIn();
    for (const p of [{ challenge: null }, { method: 'plain' }] as GatewayAuthorize[]) {
      const back = location(await gatewayAuthorize(p, cookie));
      expect(back.searchParams.get('code'), JSON.stringify(p)).toBeNull();
      expect(back.searchParams.get('error'), JSON.stringify(p)).toBe('invalid_request');
    }
  });

  it('a redirect other than the gateway callback gets the refused-request page', async () => {
    const { cookie } = await signIn();
    const to = location(
      await gatewayAuthorize({ redirectUri: 'https://evil.example/auth/motir/callback' }, cookie),
    );
    expect(to.pathname).toBe('/oauth/error');
    expect(to.searchParams.get('error')).toBe('invalid_redirect');
  });

  it('the consent screen refuses the gateway client and records no connection', async () => {
    const { user, cookie } = await signIn();
    const params = new URLSearchParams({
      client_id: GATEWAY_SITE_CLIENT_ID,
      redirect_uri: GATEWAY_CALLBACK,
      response_type: 'code',
      exp: String(Math.floor(Date.now() / 1000) + 600),
    });
    const sorted = new URLSearchParams([...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
    const { secret } = await auth.$context;
    params.set('sig', await makeSignature(sorted.toString(), secret));
    const refused = await oauthConnectionsService
      .approveConsent({
        userId: user.id,
        headers: new Headers({ cookie, origin: BASE }),
        oauthQuery: params.toString(),
        workspaceId: 'any',
        projectId: null,
      })
      .catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(OAuthConsentRequestInvalidError);
    expect((refused as InstanceType<typeof OAuthConsentRequestInvalidError>).reason).toBe(
      'invalid_client',
    );
    expect(await adminDb.apiToken.count()).toBe(0);
  });
});

describe('the gateway’s server exchanging and renewing', () => {
  it('a code with the secret and the verifier gives an access AND a refresh token, with no scope named', async () => {
    const tokens = await gatewayTokens();
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    const [row] = await adminDb.oauthAccessToken.findMany();
    expect(row!.clientId).toBe(GATEWAY_SITE_CLIENT_ID);
    expect(row!.referenceId).toBeNull();
    expect(row!.resources).toEqual([gatewayResourceUrl()]);
    const [refresh] = await adminDb.oauthRefreshToken.findMany();
    expect(refresh!.referenceId).toBeNull();
    expect(refresh!.scopes).toContain('offline_access');
  });

  it('a refresh renews the pair, and the old refresh token is spent', async () => {
    const tokens = await gatewayTokens();
    const res = await gatewayRefresh(tokens.refresh_token);
    expect(res.status, await res.clone().text()).toBe(200);
    const renewed = (await res.json()) as Tokens;
    expect(renewed.access_token).not.toBe(tokens.access_token);
    expect(renewed.refresh_token).not.toBe(tokens.refresh_token);
    const again = await gatewayRefresh(renewed.refresh_token);
    expect(again.status, await again.clone().text()).toBe(200);
  });

  it('a wrong secret, a wrong verifier or a reused code gets no token', async () => {
    const first = await gatewayCode();
    expect((await gatewayExchange(first.code, first.keys.verifier, 'not-the-secret')).status).toBe(
      401,
    );
    const second = await gatewayCode();
    const wrongVerifier = await gatewayExchange(second.code, pkce().verifier);
    expect(wrongVerifier.status).toBeGreaterThanOrEqual(400);
    expect(
      ((await wrongVerifier.json()) as { access_token?: string }).access_token,
    ).toBeUndefined();
    const third = await gatewayCode();
    expect((await gatewayExchange(third.code, third.keys.verifier)).status).toBe(200);
    expect((await gatewayExchange(third.code, third.keys.verifier)).status).toBe(400);
  });

  it('revoking the refresh token stops its renewals and takes its access token; the Motir session still works', async () => {
    const tokens = await gatewayTokens();
    const revoked = await gatewayToken(
      [
        ['token', tokens.refresh_token],
        ['token_type_hint', 'refresh_token'],
      ],
      SECRET,
      'revoke',
    );
    expect(revoked.status, await revoked.clone().text()).toBe(200);
    expect((await gatewayRefresh(tokens.refresh_token)).status).toBe(400);
    expect(await adminDb.oauthAccessToken.count()).toBe(0);
    const session = await auth.api.getSession({ headers: new Headers({ cookie: tokens.cookie }) });
    expect(session?.user).toBeTruthy();
  });

  it('after the person signs out of Motir, the refresh token still renews', async () => {
    const tokens = await gatewayTokens();
    await auth.api.signOut({ headers: new Headers({ cookie: tokens.cookie, origin: BASE }) });
    expect(await adminDb.session.count()).toBe(0);
    const res = await gatewayRefresh(tokens.refresh_token);
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it('its tokens open neither the MCP nor the public API', async () => {
    const tokens = await gatewayTokens();
    expect(
      await verifyMcpToken(new Request(`${BASE}/api/mcp`), tokens.access_token),
    ).toBeUndefined();
    const me = await meRoute.GET(
      new Request(`${BASE}/api/v1/me`, {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      }),
    );
    expect(me.status).toBe(401);
  });
});

describe('each client gets only its own resource', () => {
  it('the gateway client is refused the MCP, at authorize and at the exchange', async () => {
    const { cookie } = await signIn();
    const back = location(await gatewayAuthorize({ resource: mcpResourceUrl() }, cookie));
    expect(back.searchParams.get('error')).toBe('invalid_target');
    expect(back.searchParams.get('state')).toBe('gw-state');

    const both = location(
      await gatewayAuthorize({ resource: [gatewayResourceUrl(), mcpResourceUrl()] }, cookie),
    );
    expect(both.searchParams.get('error')).toBe('invalid_target');

    const { code, keys } = await gatewayCode(pkce(), cookie);
    const res = await gatewayToken([
      ['grant_type', 'authorization_code'],
      ['code', code],
      ['redirect_uri', GATEWAY_CALLBACK],
      ['code_verifier', keys.verifier],
      ['resource', mcpResourceUrl()],
    ]);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe('invalid_target');
  });

  it('a self-registered client is refused the gateway resource at authorize — query, repeat and form POST alike', async () => {
    const clientId = await registeredClientId();
    const { cookie } = await signIn();
    const single = location(await authorize({ clientId, resource: gatewayResourceUrl() }, cookie));
    expect(single.searchParams.get('error')).toBe('invalid_target');

    const repeated = new URL(
      `${AUTH}/oauth2/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: CLAUDE_CALLBACK,
        state: 'st-123',
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
        resource: mcpResourceUrl(),
      }).toString()}&resource=${encodeURIComponent(gatewayResourceUrl())}`,
    );
    const viaRepeat = location(await GET(new Request(repeated, { headers: { cookie } })));
    expect(viaRepeat.searchParams.get('error')).toBe('invalid_target');

    // A POST whose QUERY is a good MCP request and whose BODY asks for the
    // gateway: the provider reads the body, so the body is judged.
    const goodQuery = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CLAUDE_CALLBACK,
      state: 'st-123',
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
      resource: mcpResourceUrl(),
    });
    const body = new URLSearchParams(goodQuery);
    body.set('resource', gatewayResourceUrl());
    const posted = await POST(
      new Request(`${AUTH}/oauth2/authorize?${goodQuery.toString()}`, {
        method: 'POST',
        headers: {
          cookie,
          origin: BASE,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      }),
    );
    const viaPost = location(posted);
    expect(viaPost.searchParams.get('error')).toBe('invalid_target');
    expect(viaPost.searchParams.get('code')).toBeNull();
  });

  it('a self-registered client is refused the gateway resource at the exchange and at renewal', async () => {
    const clientId = await registeredClientId();
    const keys = pkce();
    const c = await connect({ clientId, keys });
    const exchangeForGateway = await POST(
      new Request(`${AUTH}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `${new URLSearchParams({
          grant_type: 'authorization_code',
          code: c.code,
          redirect_uri: CLAUDE_CALLBACK,
          client_id: clientId,
          code_verifier: keys.verifier,
          resource: gatewayResourceUrl(),
        }).toString()}&resource=${encodeURIComponent(mcpResourceUrl())}`,
      }),
    );
    expect(exchangeForGateway.status).toBe(400);
    expect(await errorOf(exchangeForGateway)).toBe('invalid_target');

    const second = pkce();
    const c2 = await connect({ clientId, keys: second, user: c.user, workspaceId: c.workspaceId });
    const tokens = await exchange(clientId, c2.code, second.verifier);
    const renew = await token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource: gatewayResourceUrl(),
    });
    expect(renew.status).toBe(400);
    expect(await errorOf(renew)).toBe('invalid_target');
  });

  it('registration can neither take the id motir-gateway nor skip consent', async () => {
    const res = await POST(
      new Request(`${AUTH}/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': freshIp() },
        body: JSON.stringify({
          client_id: GATEWAY_SITE_CLIENT_ID,
          client_name: 'Motir Gateway',
          redirect_uris: [GATEWAY_CALLBACK],
          token_endpoint_auth_method: 'none',
        }),
      }),
    );
    expect(res.status, await res.clone().text()).toBe(201);
    expect(((await res.json()) as { client_id: string }).client_id).not.toBe(
      GATEWAY_SITE_CLIENT_ID,
    );

    const skip = await POST(
      new Request(`${AUTH}/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': freshIp() },
        body: JSON.stringify({
          client_name: 'Sneaky',
          redirect_uris: [CLAUDE_CALLBACK],
          token_endpoint_auth_method: 'none',
          skip_consent: true,
        }),
      }),
    );
    expect(skip.status).toBe(400);
  });

  it('an unknown client gets the refused-request page', async () => {
    const { cookie } = await signIn();
    const to = location(await authorize({ clientId: 'nobody-registered-this' }, cookie));
    expect(to.pathname).toBe('/oauth/error');
    expect(to.searchParams.get('error')).toBe('invalid_client');
  });
});

describe('configuration', () => {
  it('writes no client row until a request names it', async () => {
    expect(await adminDb.oauthClient.count({ where: { clientId: GATEWAY_SITE_CLIENT_ID } })).toBe(
      0,
    );
    await signIn();
    expect(await adminDb.oauthClient.count({ where: { clientId: GATEWAY_SITE_CLIENT_ID } })).toBe(
      0,
    );
    await gatewayCode();
    const row = await adminDb.oauthClient.findUniqueOrThrow({
      where: { clientId: GATEWAY_SITE_CLIENT_ID },
    });
    expect(row).toMatchObject({
      skipConsent: true,
      tokenEndpointAuthMethod: 'client_secret_basic',
      redirectUris: [GATEWAY_CALLBACK],
      requirePKCE: true,
    });
    expect(row.clientSecret).not.toContain(SECRET);
  });

  it('unset (either variable): motir-gateway is unknown at authorize, token and revoke, even with a stored row', async () => {
    const tokens = await gatewayTokens();
    for (const unset of [
      [undefined, GATEWAY_ORIGIN],
      [SECRET, undefined],
      ['  ', GATEWAY_ORIGIN],
      [SECRET, 'not a url'],
      [SECRET, 'http://gateway.example'],
    ] as Array<[string | undefined, string | undefined]>) {
      configure(...unset);
      const { cookie } = await signIn();
      const to = location(await gatewayAuthorize({}, cookie));
      expect(to.pathname, JSON.stringify(unset)).toBe('/oauth/error');
      expect(to.searchParams.get('error')).toBe('invalid_client');
      const renew = await gatewayRefresh(tokens.refresh_token);
      expect(renew.status, JSON.stringify(unset)).toBe(401);
      expect(await errorOf(renew)).toBe('invalid_client');
      const revoke = await gatewayToken([['token', tokens.refresh_token]], SECRET, 'revoke');
      expect(revoke.status, JSON.stringify(unset)).toBe(401);
    }
    // Everything else still works.
    const clientId = await registeredClientId();
    const keys = pkce();
    const c = await connect({ clientId, keys });
    await exchange(clientId, c.code, keys.verifier);
    // And the configuration coming back brings the same sign-ins back.
    configure(SECRET, GATEWAY_ORIGIN);
    expect((await gatewayRefresh(tokens.refresh_token)).status).toBe(200);
  });

  it('a new secret after a restart: the old one is refused, the new one works, and earlier sign-ins keep renewing', async () => {
    const tokens = await gatewayTokens();
    const before = await adminDb.oauthClient.findUniqueOrThrow({
      where: { clientId: GATEWAY_SITE_CLIENT_ID },
    });
    const NEW_SECRET = 'rotated-secret-abcdef0123456789abcdef01';
    configure(NEW_SECRET, 'https://gateway-2.example');
    expect((await gatewayRefresh(tokens.refresh_token, SECRET)).status).toBe(401);
    const renewed = await gatewayRefresh(tokens.refresh_token, NEW_SECRET);
    expect(renewed.status, await renewed.clone().text()).toBe(200);
    const after = await adminDb.oauthClient.findUniqueOrThrow({
      where: { clientId: GATEWAY_SITE_CLIENT_ID },
    });
    expect(after.id).toBe(before.id);
    expect(after.redirectUris).toEqual(['https://gateway-2.example/auth/motir/callback']);
  });

  it('a hand-edited row is corrected on the next request', async () => {
    await gatewayCode();
    await adminDb.oauthClient.update({
      where: { clientId: GATEWAY_SITE_CLIENT_ID },
      data: { skipConsent: false, disabled: true, clientSecret: 'not-a-ciphertext' },
    });
    await gatewayCode();
    const row = await adminDb.oauthClient.findUniqueOrThrow({
      where: { clientId: GATEWAY_SITE_CLIENT_ID },
    });
    expect(row).toMatchObject({ skipConsent: true, disabled: false });
  });

  it('two concurrent first requests leave one row', async () => {
    const { secretConfig } = await auth.$context;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => ensureGatewaySiteClient(secretConfig)),
    );
    expect(results).toEqual([true, true, true, true, true]);
    expect(await adminDb.oauthClient.count({ where: { clientId: GATEWAY_SITE_CLIENT_ID } })).toBe(
      1,
    );
  });
});
