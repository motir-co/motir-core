// The gateway website's fixed values for the e2e lanes (Story MOTIR-12632),
// shared by `playwright.config.ts` — whose app server is the Motir that
// registers the gateway as its first-party client — and the specs that open
// Motir's sign-in as a person from the gateway, so the two cannot drift.
//
// Plain literals, no app import: the Playwright config loads this file too.

/**
 * The stand-in gateway website's port in each lane (MOTIR-12646): the main lane
 * and the acceptance lane can run on one machine at once, so each has its own.
 */
export const E2E_GATEWAY_SITE_PORTS = { main: 4317, acceptance: 4327 } as const;
export type E2eGatewayLane = keyof typeof E2E_GATEWAY_SITE_PORTS;

/** A lane's `MOTIR_GATEWAY_SITE_ORIGIN`. It is 127.0.0.1, never `localhost`:
 *  cookies ignore the port, so on `localhost` the stand-in would share Motir's
 *  session cookie and the two sites would not be separate. A loopback origin is
 *  one the redirect policy accepts over `http`. */
export function e2eGatewaySiteOrigin(lane: E2eGatewayLane): string {
  return `http://127.0.0.1:${E2E_GATEWAY_SITE_PORTS[lane]}`;
}

/** `MOTIR_GATEWAY_SITE_ORIGIN` for the main lane's app server. Nothing has to
 *  listen here for a spec that only follows the way back to its address. */
export const E2E_GATEWAY_SITE_ORIGIN = e2eGatewaySiteOrigin('main');

/** `MOTIR_GATEWAY_SITE_CLIENT_SECRET` for the app server (test-only). */
export const E2E_GATEWAY_SITE_CLIENT_SECRET = 'e2e-gateway-site-secret-0123456789abcdef';

/** The gateway's client id — `GATEWAY_SITE_CLIENT_ID` in `lib/oauth/config.ts`. */
export const E2E_GATEWAY_SITE_CLIENT_ID = 'motir-gateway';

/** Its registered callback — `GATEWAY_SITE_CALLBACK_PATH` on the origin. */
export const E2E_GATEWAY_SITE_CALLBACK = `${E2E_GATEWAY_SITE_ORIGIN}/auth/motir/callback`;

/** A lane's app-server environment for the gateway client. The configs hand it
 *  to the app server AND set it on the runner, which starts the job worker
 *  (whose clean-up job must see the same client) and the stand-in. */
export function e2eGatewaySiteEnv(lane: E2eGatewayLane) {
  return {
    MOTIR_GATEWAY_SITE_ORIGIN: e2eGatewaySiteOrigin(lane),
    MOTIR_GATEWAY_SITE_CLIENT_SECRET: E2E_GATEWAY_SITE_CLIENT_SECRET,
  } as const;
}

/** The main lane's app-server environment for the gateway client. */
export const E2E_GATEWAY_SITE_ENV = e2eGatewaySiteEnv('main');

/** The origin the running lane gave its app server: the runner's own
 *  `MOTIR_GATEWAY_SITE_ORIGIN`, which each config sets, else the main lane's. */
export function currentGatewaySiteOrigin(): string {
  return process.env['MOTIR_GATEWAY_SITE_ORIGIN'] ?? E2E_GATEWAY_SITE_ORIGIN;
}

/**
 * The `next` a person from the gateway arrives with on Motir's sign-in: the
 * gateway's authorize request, as the OAuth provider re-addresses it.
 */
export function gatewayAuthorizeNext(
  state: string,
  overrides: Record<string, string> = {},
): string {
  return `/api/auth/oauth2/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: E2E_GATEWAY_SITE_CLIENT_ID,
    redirect_uri: E2E_GATEWAY_SITE_CALLBACK,
    state,
    scope: 'offline_access',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
    ...overrides,
  }).toString()}`;
}
