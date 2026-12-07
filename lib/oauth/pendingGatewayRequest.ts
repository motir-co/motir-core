import { sanitizeNextPath } from '@/lib/navigation/nextDestination';
import { authorizeNextClientId } from './authorizeReturn';
import { GATEWAY_SITE_CLIENT_ID } from './config';

// Knowing that a person on Motir's sign-in, sign-up or password-reset pages came
// from the gateway's website (Story MOTIR-12632 · Subtask MOTIR-12643).
//
// The gateway's "Continue with Motir" opens Motir's authorize endpoint, and a
// signed-out person is sent to `/sign-in?next=/api/auth/oauth2/authorize?…`
// (`lib/oauth/authorizeReturn.ts`). Every page they can reach from there must
// carry that `next` on, or the request is lost and the person ends in the
// tracker instead of back on the gateway. This module answers ONE question —
// is this `next` the gateway's pending request? — and builds the address of
// another auth page with the request still in it.
//
// ⚠️ BROWSER-SAFE ON PURPOSE. The sign-in and sign-up cards and both reset pages
// are client components, so nothing here reads the environment or imports a
// server-only module. The address back to the gateway WITHOUT a code depends on
// the registered callback, so it is built on the server
// (`gatewaySignInReturnUrl`) and handed down; this module never builds it.
//
// ⚠️ IT GRANTS NOTHING. The answer decides which page a link opens and where a
// refused sign-in goes. The authorize endpoint checks the whole request again
// when the person arrives there with a session.

/** The gateway's authorize request a page is carrying. */
export interface PendingGatewayRequest {
  /** The same-origin `next` destination: the authorize endpoint with the request. */
  next: string;
  /** The request's query string — what `gatewaySignInReturnUrl` takes. */
  query: string;
}

/**
 * The gateway's pending authorize request, read from a page's `next`, or null
 * for anything else: no `next`, an unsafe or off-site one, a tracker page, and
 * another client's authorize request (an MCP client's included).
 *
 * The client must be the gateway's however the provider reads a repeated
 * `client_id`: `authorizeNextClientId` reads the first, the provider the last,
 * so every value must name the gateway.
 */
export function pendingGatewayRequest(
  next: string | string[] | null | undefined,
): PendingGatewayRequest | null {
  const path = sanitizeNextPath(next ?? undefined);
  if (!path) return null;
  if (authorizeNextClientId(path) !== GATEWAY_SITE_CLIENT_ID) return null;
  const query = path.slice(path.indexOf('?') + 1);
  const clientIds = new URLSearchParams(query).getAll('client_id');
  if (!clientIds.every((id) => id === GATEWAY_SITE_CLIENT_ID)) return null;
  return { next: path, query };
}

/**
 * An auth page's address (a path, with or without a query) with the pending
 * request in its `next`, replacing any `next` it had. With no request the path
 * comes back unchanged, so a person who did not come from the gateway follows
 * exactly the link they follow today.
 */
export function withPendingGatewayRequest(
  path: string,
  request: PendingGatewayRequest | null,
): string {
  if (!request) return path;
  const url = new URL(path, 'http://motir.invalid');
  url.searchParams.set('next', request.next);
  return `${url.pathname}${url.search}`;
}
