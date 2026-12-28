import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformPrincipal } from '@/lib/platform/auth';

// THE STORY INTEGRATION SUITE for "Continue with Motir" on the gateway's website
// (Story MOTIR-12632 · Subtask MOTIR-12645), in motir-core.
//
// Each piece of the story ships its own tests, some from a token or a row the
// test wrote. What is under test HERE is the handover between them, inside one
// server: a code from the real authorize, a token from the real exchange, a
// suspension, a role change or an org suspension made by Motir's own services,
// each handed to the next piece as it really arrives. Real Postgres, the real
// route handlers, nothing mocked between the layers. Beside it stand the
// limits (`gatewaySignInLimits.test.ts`, both limiters on), a Motir loaded
// without its gateway settings (`gatewaySignInSwitchedOff.test.ts`) and the
// guard on every `/api/gateway` route (`gatewayRouteGuard.test.ts`).
//
// Three conventional stand-ins, none between the layers under test: the
// platform tier's staff check (the operator pressing Suspend), `next/headers`
// (this process has no request scope), and the Client ID Metadata Document
// transport (never the real network).
vi.hoisted(() => {
  process.env['E2E_DISABLE_RATE_LIMIT'] = '1';
});

let principal: PlatformPrincipal | null = null;
vi.mock('@/lib/platform/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/platform/auth')>('@/lib/platform/auth');
  return {
    ...actual,
    requirePlatformStaff: vi.fn(async () => {
      if (!principal) throw new Error('no platform principal in this test');
      return principal;
    }),
  };
});
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000', 'x-forwarded-proto': 'http' }),
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));
const realCimdCalls = vi.hoisted(() => [] as string[]);
vi.mock('@better-auth/cimd/node', () => ({
  fetchClientMetadataResource: async (url: string) => {
    realCimdCalls.push(url);
    throw new Error(`the real CIMD transport was called in the test lane: ${url}`);
  },
}));

const { db } = await import('@/lib/db');
const { auth } = await import('@/lib/auth');
const { adminDb } = await import('../../helpers/adminDb');
const { truncateAuthTables } = await import('../../helpers/db');
const { createTestUser, TEST_PASSWORD } = await import('../../fixtures/userFixtures');
const { createTestWorkspace } = await import('../../fixtures/workspaceFixtures');
const { withTokenFor } = await import('../../fixtures/apiV1Fixtures');
const { platformSupportService } = await import('@/lib/services/platformSupportService');
const { platformOrgLifecycleService } = await import('@/lib/services/platformOrgLifecycleService');
const { organizationsService } = await import('@/lib/services/organizationsService');
const { workspacesService } = await import('@/lib/services/workspacesService');
const { twoFactorPolicyService } = await import('@/lib/services/twoFactorPolicyService');
const { oauthSweepService, OAUTH_CLIENT_UNUSED_DAYS } =
  await import('@/lib/services/oauthSweepService');
const { verifyMcpToken } = await import('@/lib/mcp/auth');
const { authenticateApiToken } = await import('@/lib/apiTokens/routeAuth');
const { requireGatewayOrg } = await import('@/lib/gatewaySite/access');
const { GatewayAccessError, gatewayAccessResponse } = await import('@/lib/gatewaySite/errors');
const { oauthAuthorizeNext } = await import('@/lib/oauth/authorizeReturn');
const { pendingGatewayRequest } = await import('@/lib/oauth/pendingGatewayRequest');
const { gatewayArrival, gatewaySuspendedReturnUrl } =
  await import('@/lib/oauth/gatewaySignInReturn');
const { GATEWAY_SITE_CLIENT_ID, gatewayResourceUrl, mcpResourceUrl } =
  await import('@/lib/oauth/config');
const { providerTokenHash } = await import('@/lib/oauth/tokenHash');
const { setClientMetadataTransportForTests } = await import('@/lib/oauth/clientMetadataDocument');
const meRoute = await import('@/app/api/v1/me/route');
const { GET } = await import('@/app/api/auth/[...all]/route');
const {
  BASE,
  CLAUDE_CALLBACK,
  authorize,
  connect,
  exchange,
  location,
  pkce,
  registeredClientId,
  signIn,
  token,
} = await import('../../helpers/oauthFlow');
const { configureGateway, gatewayRequest, setGatewayEnv } =
  await import('../../helpers/gatewayTokens');
const {
  GATEWAY_CALLBACK,
  GATEWAY_STATE,
  continuedToGateway,
  gatewayAuthorize,
  gatewayCode,
  gatewayExchange,
  gatewayQuery,
  gatewayRefresh,
  gatewayRevoke,
  oauthErrorOf,
  readAccount,
  tokensOf,
} = await import('../../helpers/gatewayFlow');

const DAY_MS = 24 * 60 * 60 * 1000;
const savedEnv = {
  secret: process.env['MOTIR_GATEWAY_SITE_CLIENT_SECRET'],
  origin: process.env['MOTIR_GATEWAY_SITE_ORIGIN'],
};

let seq = 0;
const documents = new Map<string, unknown>();

beforeEach(async () => {
  // Empties `oauth_client` too: the gateway's row comes back through Motir's own
  // code on the first request that names it, never written here.
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_audit_log" RESTART IDENTITY CASCADE');
  configureGateway();
  principal = null;
  documents.clear();
  realCimdCalls.length = 0;
  setClientMetadataTransportForTests(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const doc = documents.get(url);
    if (!doc) throw new TypeError(`no stub for ${url}`);
    return new Response(JSON.stringify(doc), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
});

afterEach(() => {
  setClientMetadataTransportForTests(null);
  setGatewayEnv(savedEnv.secret, savedEnv.origin);
  expect(realCimdCalls, 'the real CIMD transport must never run here').toEqual([]);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── helpers ──────────────────────────────────────────────────────────────────

/** A person who owns an org (through their first workspace). */
async function owner(name = 'Acme') {
  const { owner: user, workspace } = await createTestWorkspace({ name: `${name} ${++seq}` });
  return { user, workspace, organizationId: workspace.organizationId };
}

/** `user` joins `ownerOf`'s org as a plain member, through Motir's own service. */
async function joinAsMember(user: { id: string }, ownerOf: { workspace: { id: string } }) {
  await workspacesService.addMember({ userId: user.id, workspaceId: ownerOf.workspace.id });
}

async function staff(role: 'operator' | 'superadmin' = 'superadmin') {
  const user = await createTestUser({ email: `ops-gateway-${++seq}@moooon.net` });
  await adminDb.user.update({ where: { id: user.id }, data: { platformRole: role } });
  principal = { userId: user.id, email: user.email, role };
  return principal;
}

/** Motir staff suspend a person, with the real service (which also ends every
 * Motir session of theirs). */
async function suspendPerson(userId: string) {
  await platformSupportService.setSuspended(await staff('operator'), userId, true, 'abuse report');
}

async function suspendOrg(organizationId: string) {
  await platformOrgLifecycleService.suspend(await staff('superadmin'), organizationId, 'fraud');
}

/** A route that exists only in this test: the shape every future `/api/gateway`
 * route that spends an org's money takes. */
async function billingRoute(bearer: string, organizationId: string) {
  const req = gatewayRequest(`${BASE}/api/gateway/orgs/${organizationId}/spend`, bearer);
  try {
    const access = await requireGatewayOrg(req, organizationId, { billing: true });
    return { status: 200, code: access.role as string };
  } catch (err) {
    if (!(err instanceof GatewayAccessError)) throw err;
    const res = gatewayAccessResponse(err);
    return { status: res.status, code: ((await res.json()) as { code: string }).code };
  }
}

async function sessionAlive(cookie: string) {
  return Boolean((await auth.api.getSession({ headers: new Headers({ cookie }) }))?.user);
}

// ── from code to account ─────────────────────────────────────────────────────

describe('from code to account', () => {
  it('the exchanged token and the renewed one each read the same person and org', async () => {
    const { user, organizationId } = await owner();
    const { tokens } = await continuedToGateway(user);

    const first = await readAccount(tokens.access_token);
    expect(first.status).toBe(200);
    expect(first.body.person).toEqual({
      id: user.id,
      name: user.name,
      email: user.email,
      platformSuperadmin: false,
    });
    expect(first.body.organizations).toEqual([
      expect.objectContaining({ id: organizationId, role: 'owner', canManageBilling: true }),
    ]);

    const renewed = await tokensOf(await gatewayRefresh(tokens.refresh_token));
    expect(renewed.access_token).not.toBe(tokens.access_token);
    const second = await readAccount(renewed.access_token);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
  });

  it('revoking the refresh token ends the pair on the next call; the Motir session goes on', async () => {
    const { user } = await owner();
    const { tokens, cookie } = await continuedToGateway(user);
    const current = await tokensOf(await gatewayRefresh(tokens.refresh_token));
    expect((await readAccount(current.access_token)).status).toBe(200);

    const revoked = await gatewayRevoke(current.refresh_token);
    expect(revoked.status, await revoked.clone().text()).toBe(200);

    expect((await readAccount(current.access_token)).status).toBe(401);
    const renewal = await gatewayRefresh(current.refresh_token);
    expect(renewal.status).not.toBe(200);
    expect((await oauthErrorOf(renewal)).error).toBeTruthy();

    // The person is still signed in to Motir: the same cookie gets a new code
    // straight away, with no sign-in in between.
    expect(await sessionAlive(cookie)).toBe(true);
    await gatewayCode(cookie);
  });
});

// ── one suspension, every door ───────────────────────────────────────────────

describe('one suspension by Motir staff closes every door', () => {
  it('the account read, the renewal and an unused code are all refused with account_suspended', async () => {
    const { user } = await owner();
    const { tokens, cookie } = await continuedToGateway(user);
    const unused = await gatewayCode(cookie);

    await suspendPerson(user.id);
    // The real suspension also ends the person's Motir sessions.
    expect(await adminDb.session.count({ where: { userId: user.id } })).toBe(0);

    const read = await readAccount(tokens.access_token);
    expect(read.status).toBe(403);
    expect(read.body.code).toBe('account_suspended');

    for (const res of [
      await gatewayRefresh(tokens.refresh_token),
      await gatewayExchange(unused.code, unused.keys.verifier),
    ]) {
      expect(res.status).toBe(400);
      expect(await oauthErrorOf(res)).toMatchObject({
        error: 'invalid_grant',
        error_description: 'account_suspended',
      });
    }
  });

  it('authorize sends them to sign in, the sign-in is refused, and the way out is account_suspended', async () => {
    const { user } = await owner();
    const { cookie } = await signIn(user);
    await gatewayCode(cookie);
    await suspendPerson(user.id);

    // The old cookie names a session that no longer exists: no code, sign in.
    const to = location(await gatewayAuthorize(gatewayQuery(), cookie));
    expect(to.pathname).toBe('/sign-in');
    expect(to.searchParams.get('code')).toBeNull();

    const attempt = await auth.api.signInEmail({
      body: { email: user.email, password: TEST_PASSWORD },
      headers: new Headers({ origin: BASE }),
      asResponse: true,
    });
    expect(attempt.status).not.toBe(200);
    expect(await adminDb.session.count({ where: { userId: user.id } })).toBe(0);

    // The pages send a suspended person with the gateway's request back to its
    // callback, which says why on its own page.
    const next = oauthAuthorizeNext(to.searchParams);
    const back = new URL(gatewaySuspendedReturnUrl(next)!);
    expect(`${back.origin}${back.pathname}`).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('error')).toBe('account_suspended');
    expect(back.searchParams.get('state')).toBe(GATEWAY_STATE);
    expect(back.searchParams.get('code')).toBeNull();
  });

  it('an org’s two-factor rule switched on after sign-in refuses the next renewal, not the live token', async () => {
    const org = await owner();
    // The owner sets the rule; Motir requires them to hold two-factor first.
    await adminDb.user.update({ where: { id: org.user.id }, data: { twoFactorEnabled: true } });
    const member = await createTestUser();
    await joinAsMember(member, org);
    const { tokens } = await continuedToGateway(member);

    await twoFactorPolicyService.setOrganizationPolicy({
      organizationId: org.organizationId,
      actorUserId: org.user.id,
      requiresTwoFactor: true,
    });

    const renewal = await gatewayRefresh(tokens.refresh_token);
    expect(renewal.status).toBe(400);
    expect(await oauthErrorOf(renewal)).toMatchObject({
      error: 'invalid_grant',
      error_description: 'two_factor_required',
    });
    expect((await readAccount(tokens.access_token)).status).toBe(200);
  });
});

// ── the org check on a real token ────────────────────────────────────────────

describe('requireGatewayOrg on a token from the real exchange', () => {
  it('refuses in its order: not_a_member, org_suspended, then billing_required', async () => {
    const other = await owner('Elsewhere');
    const suspended = await owner('Closed');
    const active = await owner('Open');
    const person = await createTestUser();
    await joinAsMember(person, suspended);
    await joinAsMember(person, active);
    await suspendOrg(suspended.organizationId);
    const { tokens } = await continuedToGateway(person);

    expect(await billingRoute(tokens.access_token, 'org_does_not_exist')).toEqual({
      status: 403,
      code: 'not_a_member',
    });
    expect(await billingRoute(tokens.access_token, other.organizationId)).toEqual({
      status: 403,
      code: 'not_a_member',
    });
    // A plain member of a suspended org hears the suspension first.
    expect(await billingRoute(tokens.access_token, suspended.organizationId)).toEqual({
      status: 403,
      code: 'org_suspended',
    });
    expect(await billingRoute(tokens.access_token, active.organizationId)).toEqual({
      status: 403,
      code: 'billing_required',
    });
  });

  it('a promotion, a demotion, a removal and an org suspension hold on the very next call', async () => {
    const org = await owner('Roles');
    const second = await owner('Second');
    const person = await createTestUser();
    await joinAsMember(person, org);
    await joinAsMember(person, second);
    await organizationsService.changeMemberRole({
      organizationId: second.organizationId,
      userId: person.id,
      role: 'admin',
      actorUserId: second.user.id,
    });
    const { tokens } = await continuedToGateway(person);
    const call = () => billingRoute(tokens.access_token, org.organizationId);

    const change = (role: 'admin' | 'member') =>
      organizationsService.changeMemberRole({
        organizationId: org.organizationId,
        userId: person.id,
        role,
        actorUserId: org.user.id,
      });
    await change('admin');
    expect(await call()).toEqual({ status: 200, code: 'admin' });
    await change('member');
    expect(await call()).toEqual({ status: 403, code: 'billing_required' });
    await organizationsService.removeMember({
      organizationId: org.organizationId,
      userId: person.id,
      actorUserId: org.user.id,
    });
    expect(await call()).toEqual({ status: 403, code: 'not_a_member' });

    expect(await billingRoute(tokens.access_token, second.organizationId)).toEqual({
      status: 200,
      code: 'admin',
    });
    await suspendOrg(second.organizationId);
    expect(await billingRoute(tokens.access_token, second.organizationId)).toEqual({
      status: 403,
      code: 'org_suspended',
    });
  });
});

// ── the two sides never cross ────────────────────────────────────────────────

describe('the gateway’s tokens and Motir’s other tokens never cross', () => {
  it('a gateway token opens neither the MCP, nor /api/v1/me, nor the shared token check', async () => {
    const { user } = await owner();
    const { tokens } = await continuedToGateway(user);
    const bearer = { authorization: `Bearer ${tokens.access_token}` };

    expect(await verifyMcpToken(new Request(`${BASE}/api/mcp`), tokens.access_token)).toBe(
      undefined,
    );
    const me = await meRoute.GET(new Request(`${BASE}/api/v1/me`, { headers: bearer }));
    expect(me.status).toBe(401);
    expect(
      await authenticateApiToken(
        new Request(`${BASE}/api/v1/work-items`, { headers: bearer }),
        'project:browse',
      ),
    ).toEqual({ ok: false, reason: 'unauthenticated' });
  });

  it('an MCP token, a personal access token and a bare Motir session get 401 on the account read', async () => {
    const clientId = await registeredClientId();
    const keys = pkce();
    const connected = await connect({ clientId, keys });
    const mcp = await exchange(clientId, connected.code, keys.verifier);
    const { workspace } = await createTestWorkspace({ ownerUserId: connected.user.id });
    const pat = await withTokenFor(connected.user, workspace);

    for (const bearer of [mcp.access_token, pat.token]) {
      const read = await readAccount(bearer);
      expect(read.status).toBe(401);
      expect(read.body.code).toBe('unauthorized');
    }
    const cookieOnly = await readAccount(undefined, { cookie: connected.cookie });
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.body.code).toBe('unauthorized');

    // Both still work where they belong.
    expect(await verifyMcpToken(new Request(`${BASE}/api/mcp`), mcp.access_token)).toBeDefined();
    expect(await verifyMcpToken(new Request(`${BASE}/api/mcp`), pat.token)).toBeDefined();
  });

  it('a self-registered client and a metadata-document client get no gateway token anywhere, nor skip consent', async () => {
    const documentClient = `https://client-gw-${++seq}.example/oauth/client-metadata`;
    documents.set(documentClient, {
      client_id: documentClient,
      client_name: 'Claude',
      client_uri: new URL(documentClient).origin,
      redirect_uris: [CLAUDE_CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    const clients = [await registeredClientId(), documentClient];

    for (const clientId of clients) {
      // 1. At authorize: asking for the gateway's resource never reaches consent
      //    and never issues a code.
      const { cookie } = await signIn();
      const asked = await authorize(
        { clientId, resource: gatewayResourceUrl(), scope: 'offline_access' },
        cookie,
      );
      if (asked.status >= 300 && asked.status < 400) {
        const to = location(asked);
        expect(to.pathname, clientId).not.toBe('/oauth/consent');
        expect(to.searchParams.get('code'), clientId).toBeNull();
      } else {
        expect(asked.status, clientId).toBeGreaterThanOrEqual(400);
      }

      // 2. An ordinary MCP sign-in stops at consent: no code before approval.
      const ordinary = location(await authorize({ clientId, scope: 'offline_access' }, cookie));
      expect(ordinary.pathname, clientId).toBe('/oauth/consent');
      expect(ordinary.searchParams.get('code'), clientId).toBeNull();

      // 3. Their own real MCP code, exchanged for the gateway's resource.
      const keys = pkce();
      const c = await connect({ clientId, keys });
      const forGateway = await token({
        grant_type: 'authorization_code',
        code: c.code,
        redirect_uri: CLAUDE_CALLBACK,
        client_id: clientId,
        code_verifier: keys.verifier,
        resource: gatewayResourceUrl(),
      });
      expect(forGateway.status, clientId).toBe(400);

      // 4. Their own real MCP refresh token, renewed for the gateway's resource.
      const again = pkce();
      const c2 = await connect({ clientId, keys: again, user: c.user, workspaceId: c.workspaceId });
      const mcp = await exchange(clientId, c2.code, again.verifier);
      const renew = await token({
        grant_type: 'refresh_token',
        refresh_token: mcp.refresh_token,
        client_id: clientId,
        resource: gatewayResourceUrl(),
      });
      expect(renew.status, clientId).toBe(400);
    }

    const gatewayBound = await adminDb.oauthAccessToken.count({
      where: { resources: { has: gatewayResourceUrl() } },
    });
    expect(gatewayBound).toBe(0);
    expect(
      await adminDb.oauthAccessToken.count({ where: { clientId: { in: clients } } }),
    ).toBeGreaterThan(0);
    expect(mcpResourceUrl()).not.toBe(gatewayResourceUrl());
  });
});

// ── the clean-up job and a live sign-in ──────────────────────────────────────

describe('the clean-up job beside a live gateway sign-in', () => {
  it('keeps the gateway client and a live pair, and removes an expired pair', async () => {
    const live = await owner('Live');
    const stale = await owner('Stale');
    const livePair = (await continuedToGateway(live.user)).tokens;
    const stalePair = (await continuedToGateway(stale.user)).tokens;

    // Only time is set by hand: the stored client is older than the job's limit,
    // and the stale pair has run out.
    const old = new Date(Date.now() - (OAUTH_CLIENT_UNUSED_DAYS + 5) * DAY_MS);
    await adminDb.oauthClient.update({
      where: { clientId: GATEWAY_SITE_CLIENT_ID },
      data: { createdAt: old },
    });
    const past = new Date(Date.now() - DAY_MS);
    await adminDb.oauthAccessToken.updateMany({
      where: { token: providerTokenHash(stalePair.access_token) },
      data: { expiresAt: past },
    });
    await adminDb.oauthRefreshToken.updateMany({
      where: { userId: stale.user.id, clientId: GATEWAY_SITE_CLIENT_ID },
      data: { expiresAt: past },
    });

    await oauthSweepService.sweep();

    expect(await adminDb.oauthClient.count({ where: { clientId: GATEWAY_SITE_CLIENT_ID } })).toBe(
      1,
    );
    expect((await readAccount(livePair.access_token)).status).toBe(200);
    await tokensOf(await gatewayRefresh(livePair.refresh_token));
    expect(
      await adminDb.oauthAccessToken.count({
        where: { token: providerTokenHash(stalePair.access_token) },
      }),
    ).toBe(0);
    expect(await adminDb.oauthRefreshToken.count({ where: { userId: stale.user.id } })).toBe(0);
  });
});

// ── the request the pages carry ──────────────────────────────────────────────

describe('the request the sign-in pages carry is the one authorize accepts', () => {
  it('a signed-out arrival resumes to the gateway with a code, and its way back says access_denied', async () => {
    const keys = pkce();
    const to = location(await gatewayAuthorize(gatewayQuery(keys.challenge)));
    expect(to.pathname).toBe('/sign-in');

    // What the sign-in page makes of the arrival, and what its pages read.
    const next = oauthAuthorizeNext(to.searchParams)!;
    const request = pendingGatewayRequest(next);
    expect(request).not.toBeNull();

    const { cookie } = await signIn();
    const back = location(
      await GET(new Request(`${BASE}${request!.next}`, { headers: { cookie } })),
    );
    expect(`${back.origin}${back.pathname}`).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('state')).toBe(GATEWAY_STATE);
    const code = back.searchParams.get('code');
    expect(code).toBeTruthy();
    await tokensOf(await gatewayExchange(code!, keys.verifier));

    const wayBack = new URL(gatewayArrival(next)!.wayBackUrl);
    expect(`${wayBack.origin}${wayBack.pathname}`).toBe(GATEWAY_CALLBACK);
    expect(wayBack.searchParams.get('error')).toBe('access_denied');
    expect(wayBack.searchParams.get('state')).toBe(GATEWAY_STATE);
    expect(wayBack.searchParams.get('code')).toBeNull();
  });
});
