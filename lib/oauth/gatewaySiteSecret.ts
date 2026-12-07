import { createHash, timingSafeEqual } from 'node:crypto';
import { GATEWAY_SITE_CLIENT_ID } from './config';
import { gatewaySiteClientConfig } from './gatewaySiteClient';

// Does this request come from the gateway's own website? (Story MOTIR-12632 ·
// Subtask MOTIR-12641.) The ONE check, used by three callers that must agree:
//
//   - the app-level limiter (`lib/rateLimit/authGuard.ts`), which counts a
//     proven request in the website's own share instead of against its address;
//   - Better-Auth's limiter (`customRules` in `lib/auth/index.ts`), which lets a
//     proven request through its per-address rule;
//   - the sign-in policy (`lib/auth/gatewaySignInPolicy.ts`), which tells only
//     the proven website WHY a person's code or refresh token is refused.
//
// The website's server makes every person's requests from one address, so a
// per-address limit throttles all of them at once. A request that merely NAMES
// `motir-gateway` proves nothing and is counted like any other.
//
// It compares against the CONFIGURED secret (`MOTIR_GATEWAY_SITE_CLIENT_SECRET`)
// and makes no database call: it runs in front of every token and revoke
// request, before the library, and a limiter that reads the database to decide
// whether to count is a limiter a flood can still reach the database through.

/** The credentials a client-authenticated request carries. */
export interface ClientCredentials {
  clientId: string | undefined;
  clientSecret: string | undefined;
}

/**
 * The client credentials in an `Authorization: Basic` header (RFC 6749 §2.3.1:
 * both parts form-encoded before joining), or null when the header is absent
 * or not Basic.
 */
export function basicCredentials(
  authorization: string | null | undefined,
): ClientCredentials | null {
  const encoded = authorization?.match(/^Basic\s+(\S+)$/i)?.[1];
  if (!encoded) return null;
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return null;
  try {
    const formDecode = (part: string) => decodeURIComponent(part.replace(/\+/g, ' '));
    return {
      clientId: formDecode(decoded.slice(0, separator)),
      clientSecret: formDecode(decoded.slice(separator + 1)),
    };
  } catch {
    return null;
  }
}

/** Constant-time equality over two strings of any length (compared as digests). */
function sameSecret(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Whether these credentials are the gateway website's: its client id with the
 * configured secret. False whenever the client is not configured.
 */
export function credentialsProveGatewaySite(credentials: ClientCredentials | null): boolean {
  const config = gatewaySiteClientConfig();
  if (!config || !credentials) return false;
  if (credentials.clientId !== GATEWAY_SITE_CLIENT_ID) return false;
  if (typeof credentials.clientSecret !== 'string' || credentials.clientSecret.length === 0) {
    return false;
  }
  return sameSecret(credentials.clientSecret, config.secret);
}

/**
 * The credentials a request carries: the Basic header when there is one (the
 * method the client is registered with), else `client_id` / `client_secret` in a
 * form body (`client_secret_post`). Reads a CLONE of the body, so the handler
 * after it still gets the stream.
 */
async function requestCredentials(req: Request): Promise<ClientCredentials | null> {
  const basic = basicCredentials(req.headers.get('authorization'));
  if (basic) return basic;
  const type = req.headers.get('content-type')?.toLowerCase() ?? '';
  if (!req.body || !type.includes('application/x-www-form-urlencoded')) return null;
  try {
    const form = new URLSearchParams(await req.clone().text());
    return {
      clientId: form.get('client_id') ?? undefined,
      clientSecret: form.get('client_secret') ?? undefined,
    };
  } catch {
    return null;
  }
}

/** Whether a raw request proves the gateway website's client secret. */
export async function requestProvesGatewaySite(req: Request): Promise<boolean> {
  if (!gatewaySiteClientConfig()) return false;
  return credentialsProveGatewaySite(await requestCredentials(req));
}
