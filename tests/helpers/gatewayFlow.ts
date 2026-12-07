import { expect } from 'vitest';
import { GATEWAY_SITE_CLIENT_ID, gatewayResourceUrl } from '@/lib/oauth/config';
import { GET, POST } from '@/app/api/auth/[...all]/route';
import { GET as accountGET } from '@/app/api/gateway/account/route';
import type { GatewayAccountDTO } from '@/lib/dto/gatewayAccount';
import { AUTH, BASE, freshIp, location, pkce, signIn } from './oauthFlow';
import { GATEWAY_TEST_ORIGIN, GATEWAY_TEST_SECRET, gatewayRequest } from './gatewayTokens';

// The gateway website's half of "Continue with Motir" as its server and the
// person's browser drive it, against the real auth route (Story MOTIR-12632 ·
// Subtask MOTIR-12645). Every token here comes out of the real authorize and the
// real exchange; the story's integration suites read as the step they test.
//
// ⚠️ Import this AFTER a suite's `vi.hoisted` env (Better-Auth freezes its rate
// limit config at import) — i.e. with `await import('../../helpers/gatewayFlow')`.

export const GATEWAY_CALLBACK = `${GATEWAY_TEST_ORIGIN}/auth/motir/callback`;
export const GATEWAY_STATE = 'gw-journey-state';
export { GATEWAY_TEST_SECRET };

export interface GatewayTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

/** The gateway's authorize query, as its website sends a person to Motir. */
export function gatewayQuery(challenge = pkce().challenge): URLSearchParams {
  return new URLSearchParams({
    response_type: 'code',
    client_id: GATEWAY_SITE_CLIENT_ID,
    redirect_uri: GATEWAY_CALLBACK,
    state: GATEWAY_STATE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: gatewayResourceUrl(),
  });
}

/** The person's browser opening authorize, with their Motir cookie or none,
 * from `ip` when one is given (as the limiters see a browser's address). */
export function gatewayAuthorize(
  query: URLSearchParams,
  cookie?: string,
  ip?: string,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers['cookie'] = cookie;
  if (ip) headers['x-forwarded-for'] = ip;
  return GET(new Request(`${AUTH}/oauth2/authorize?${query.toString()}`, { headers }));
}

export function basic(clientId: string, secret: string): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString('base64')}`;
}

/** A request from the gateway's server: Basic auth, a form body. */
export function gatewayPost(
  path: 'token' | 'revoke',
  form: Array<[string, string]>,
  secret = GATEWAY_TEST_SECRET,
  ip = freshIp(),
): Promise<Response> {
  return POST(
    new Request(`${AUTH}/oauth2/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basic(GATEWAY_SITE_CLIENT_ID, secret),
        'x-forwarded-for': ip,
      },
      body: new URLSearchParams(form).toString(),
    }),
  );
}

/** A signed-in person goes through authorize and comes back with a code. */
export async function gatewayCode(cookie: string, keys = pkce(), ip?: string) {
  const back = location(await gatewayAuthorize(gatewayQuery(keys.challenge), cookie, ip));
  expect(`${back.origin}${back.pathname}`).toBe(GATEWAY_CALLBACK);
  expect(back.searchParams.get('state')).toBe(GATEWAY_STATE);
  const code = back.searchParams.get('code');
  expect(code, back.toString()).toBeTruthy();
  return { code: code!, keys };
}

export function gatewayExchange(code: string, verifier: string, ip?: string): Promise<Response> {
  return gatewayPost(
    'token',
    [
      ['grant_type', 'authorization_code'],
      ['code', code],
      ['redirect_uri', GATEWAY_CALLBACK],
      ['code_verifier', verifier],
    ],
    GATEWAY_TEST_SECRET,
    ip,
  );
}

export function gatewayRefresh(refreshToken: string): Promise<Response> {
  return gatewayPost('token', [
    ['grant_type', 'refresh_token'],
    ['refresh_token', refreshToken],
  ]);
}

export function gatewayRevoke(
  refreshToken: string,
  ip?: string,
  secret = GATEWAY_TEST_SECRET,
): Promise<Response> {
  return gatewayPost(
    'revoke',
    [
      ['token', refreshToken],
      ['token_type_hint', 'refresh_token'],
    ],
    secret,
    ip,
  );
}

/** Read a token response that must have succeeded. */
export async function tokensOf(res: Response): Promise<GatewayTokens> {
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as GatewayTokens;
}

/** A person signed in to Motir (a fresh one unless given) who has continued to
 * the gateway: their cookie and the token pair the gateway's server holds. */
export async function continuedToGateway(user?: Parameters<typeof signIn>[0]) {
  const session = await signIn(user);
  const { code, keys } = await gatewayCode(session.cookie);
  const tokens = await tokensOf(await gatewayExchange(code, keys.verifier));
  return { ...session, tokens };
}

/** The OAuth error of a refused token request. */
export async function oauthErrorOf(
  res: Response,
): Promise<{ error?: string; error_description?: string }> {
  return (await res.json().catch(() => ({}))) as { error?: string; error_description?: string };
}

/** GET /api/gateway/account with `bearer`, as the gateway's server calls it. */
export async function readAccount(
  bearer?: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: GatewayAccountDTO & { code?: string } }> {
  const res = await accountGET(gatewayRequest(`${BASE}/api/gateway/account`, bearer, { headers }));
  return { status: res.status, body: (await res.json()) as GatewayAccountDTO & { code?: string } };
}
