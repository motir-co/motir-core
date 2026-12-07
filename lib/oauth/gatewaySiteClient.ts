import { symmetricDecrypt, symmetricEncrypt, type SecretConfig } from 'better-auth/crypto';
import { getOAuthProviderState } from '@better-auth/oauth-provider';
import type { OauthClient } from '@/generated/prisma/client';
import { oauthClientRepository } from '@/lib/repositories/oauthClientRepository';
import { withSystemContext } from '@/lib/workspaces/context';
import { GATEWAY_SITE_CLIENT_ID, OAUTH_SCOPES } from './config';
import { isAllowedRedirectUri } from './redirectPolicy';

// The Motir gateway's own site as an OAuth client of Motir (Story MOTIR-12632 ·
// Subtask MOTIR-12640): "Continue with Motir" on the gateway signs a person in
// with their Motir account. It is the ONE client Motir configures rather than
// one that registers itself, and it differs from every MCP client in three ways:
//
//   - CONFIDENTIAL — it authenticates at the token endpoint with a secret
//     (`client_secret_basic`), on top of S256 PKCE, which it must still send;
//   - FIRST-PARTY — no consent screen and no workspace choice: a signed-in person
//     goes straight back to the gateway with a code (`skipConsent`);
//   - its grants carry NO connection — the tokens act for the person on the
//     gateway account resource only, never through the MCP.
//
// Its configuration is two environment variables, both OPTIONAL. Unset (either
// one), the client does not exist as far as Motir is concerned: the policy
// refuses `motir-gateway` at authorize, token and revoke even if a row was stored
// by an earlier configuration (`lib/auth/mcpOAuthPolicy.ts`).
//
// The `oauth_client` row is written LAZILY — on the first request that names the
// client, never at import or startup, so a process boots with no database call
// and a database blip at boot cannot fail it (the reason `./lazyResourceSeed.ts`
// exists). Each such request reads the row and, when it differs from the
// configuration (a new secret, a new origin, a hand-edited flag), corrects it IN
// PLACE: the id stays, so every refresh token already issued keeps renewing.

/** The environment variable holding the gateway site's client secret. */
export const GATEWAY_SITE_CLIENT_SECRET_ENV = 'MOTIR_GATEWAY_SITE_CLIENT_SECRET';
/** The environment variable holding the gateway site's origin. */
export const GATEWAY_SITE_ORIGIN_ENV = 'MOTIR_GATEWAY_SITE_ORIGIN';

/** Where on the gateway site Motir sends a person back with the code. */
export const GATEWAY_SITE_CALLBACK_PATH = '/auth/motir/callback';

/** The client's name — what Motir's own screens say when they name it. */
export const GATEWAY_SITE_CLIENT_NAME = 'Motir Gateway';

export interface GatewaySiteClientConfig {
  secret: string;
  /** The gateway site's origin, normalised to scheme and host, no path or trailing slash. */
  origin: string;
  /** `<origin>/auth/motir/callback` — the only redirect it may use. */
  redirectUri: string;
}

/**
 * The gateway site's client configuration, read from the environment at CALL
 * time (so a test or a restarted process sees the current values), or null when
 * either variable is unset or blank, or the origin is not an `https` origin (or
 * `http` on a loopback host, for local development) — the same rule every
 * registered redirect follows (`./redirectPolicy.ts`).
 */
export function gatewaySiteClientConfig(): GatewaySiteClientConfig | null {
  const secret = process.env[GATEWAY_SITE_CLIENT_SECRET_ENV]?.trim();
  const rawOrigin = process.env[GATEWAY_SITE_ORIGIN_ENV]?.trim();
  if (!secret || !rawOrigin) return null;
  let origin: string;
  try {
    origin = new URL(rawOrigin).origin;
  } catch {
    return null;
  }
  const redirectUri = `${origin}${GATEWAY_SITE_CALLBACK_PATH}`;
  if (!isAllowedRedirectUri(redirectUri)) return null;
  return { secret, origin, redirectUri };
}

/** Every column the configuration decides, except the secret (stored encrypted
 * with a fresh nonce each time, so compared by decrypting). */
function desiredColumns(config: GatewaySiteClientConfig) {
  return {
    name: GATEWAY_SITE_CLIENT_NAME,
    uri: config.origin,
    redirectUris: [config.redirectUri],
    tokenEndpointAuthMethod: 'client_secret_basic',
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
    scopes: [...OAUTH_SCOPES],
    applicationType: 'web',
    skipConsent: true,
    disabled: false,
    requirePKCE: true,
    userId: null,
    referenceId: null,
    clientDiscoveryId: null,
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

async function holdsSecret(
  stored: string | null,
  secret: string,
  key: string | SecretConfig,
): Promise<boolean> {
  if (!stored) return false;
  try {
    return (await symmetricDecrypt({ key, data: stored })) === secret;
  } catch {
    // Not decryptable with today's key (a rotated BETTER_AUTH_SECRET, a hand
    // edit): the row is wrong, and rewriting it is the cure.
    return false;
  }
}

/** Whether the stored row already IS the configured client. */
async function matches(
  row: OauthClient,
  config: GatewaySiteClientConfig,
  key: string | SecretConfig,
): Promise<boolean> {
  const want = desiredColumns(config);
  return (
    row.name === want.name &&
    row.uri === want.uri &&
    sameList(row.redirectUris, want.redirectUris) &&
    row.tokenEndpointAuthMethod === want.tokenEndpointAuthMethod &&
    sameList(row.grantTypes, want.grantTypes) &&
    sameList(row.responseTypes, want.responseTypes) &&
    sameList(row.scopes, want.scopes) &&
    row.applicationType === want.applicationType &&
    row.skipConsent === true &&
    row.disabled === false &&
    row.requirePKCE === true &&
    row.userId === null &&
    row.referenceId === null &&
    row.clientDiscoveryId === null &&
    (await holdsSecret(row.clientSecret, config.secret, key))
  );
}

/**
 * Make the stored `motir-gateway` row match the configuration, and say whether
 * the client exists. `key` is Better-Auth's own secret config
 * (`ctx.context.secretConfig`) — the key the provider decrypts client secrets
 * with, so the secret is stored exactly as a registration would store it.
 *
 * Returns false, and writes nothing, when the client is not configured. A row
 * left by an earlier configuration is left in place (its refresh tokens renew
 * again if the configuration comes back) — the policy refuses it meanwhile.
 */
export async function ensureGatewaySiteClient(key: string | SecretConfig): Promise<boolean> {
  const config = gatewaySiteClientConfig();
  if (!config) return false;
  const existing = await oauthClientRepository.findByClientId(GATEWAY_SITE_CLIENT_ID);
  if (existing && (await matches(existing, config, key))) return true;
  const clientSecret = await symmetricEncrypt({ key, data: config.secret });
  await withSystemContext((tx) =>
    oauthClientRepository.upsertByClientId(
      GATEWAY_SITE_CLIENT_ID,
      { ...desiredColumns(config), clientSecret },
      tx,
    ),
  );
  return true;
}

/**
 * Whether the authorization the provider is answering RIGHT NOW is the gateway
 * site's — read from the provider's own request state, which holds the request
 * it validated (`getOAuthProviderState`). The auth config asks it to stamp no
 * connection on the gateway's grants (`consentReferenceId`). False outside an
 * authorization.
 */
export async function gatewaySiteAuthorizationInFlight(): Promise<boolean> {
  try {
    const state = await getOAuthProviderState();
    const query = state?.query;
    if (!query) return false;
    return new URLSearchParams(query).get('client_id') === GATEWAY_SITE_CLIENT_ID;
  } catch {
    return false;
  }
}
