// The gateway website's fixed values for the e2e lanes (Story MOTIR-12632),
// shared by `playwright.config.ts` — whose app server is the Motir that
// registers the gateway as its first-party client — and the specs that open
// Motir's sign-in as a person from the gateway, so the two cannot drift.
//
// Plain literals, no app import: the Playwright config loads this file too.

/** `MOTIR_GATEWAY_SITE_ORIGIN` for the app server: a loopback origin, which the
 *  redirect policy accepts over `http`. Nothing has to listen here for a spec
 *  that only follows the way back to its address. */
export const E2E_GATEWAY_SITE_ORIGIN = 'http://127.0.0.1:4317';

/** `MOTIR_GATEWAY_SITE_CLIENT_SECRET` for the app server (test-only). */
export const E2E_GATEWAY_SITE_CLIENT_SECRET = 'e2e-gateway-site-secret-0123456789abcdef';

/** The gateway's client id — `GATEWAY_SITE_CLIENT_ID` in `lib/oauth/config.ts`. */
export const E2E_GATEWAY_SITE_CLIENT_ID = 'motir-gateway';

/** Its registered callback — `GATEWAY_SITE_CALLBACK_PATH` on the origin. */
export const E2E_GATEWAY_SITE_CALLBACK = `${E2E_GATEWAY_SITE_ORIGIN}/auth/motir/callback`;

/** The app server's environment for the gateway client. */
export const E2E_GATEWAY_SITE_ENV = {
  MOTIR_GATEWAY_SITE_ORIGIN: E2E_GATEWAY_SITE_ORIGIN,
  MOTIR_GATEWAY_SITE_CLIENT_SECRET: E2E_GATEWAY_SITE_CLIENT_SECRET,
} as const;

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
