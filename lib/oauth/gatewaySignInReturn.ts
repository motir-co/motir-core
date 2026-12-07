import { AUTH_BASE_PATH, GATEWAY_SITE_CLIENT_ID, authorizationServerIssuer } from './config';
import { gatewaySiteClientConfig } from './gatewaySiteClient';
import { pendingGatewayRequest } from './pendingGatewayRequest';

// Returning a person to the gateway's website WITHOUT a code (Story MOTIR-12632 ·
// Subtask MOTIR-12641): the way back from Motir's sign-in, and a person Motir
// refuses because their account is suspended.
//
// ⚠️ THE ADDRESS IS THE CONFIGURED CALLBACK, NEVER THE ONE IN THE REQUEST. The
// request's `redirect_uri` is only compared with it: anything other than an
// exact match answers null, as does any other client and an unconfigured
// gateway. So this helper can only ever send a person to the one address Motir
// was told belongs to the gateway, whatever a crafted request says.
//
// It reads the environment (the gateway's configuration) and nothing else: no
// session, no database, no write. A page works it out on the server and hands
// the browser the finished address.

/** The reasons Motir sends a person back to the gateway with. */
export type GatewaySignInRefusal = 'access_denied' | 'account_suspended';

/** An authorize request's parameters, as the query string, its parsed form, or
 *  a record (the provider's parsed query). */
export type AuthorizeParameters = URLSearchParams | string | Record<string, unknown>;

function asSearchParams(params: AuthorizeParameters): URLSearchParams {
  if (params instanceof URLSearchParams) return params;
  if (typeof params === 'string') return new URLSearchParams(params);
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (typeof v === 'string') out.append(name, v);
    }
  }
  return out;
}

/** A parameter as the provider reads it: the last of a repeat. */
function last(params: URLSearchParams, name: string): string | undefined {
  const all = params.getAll(name);
  return all.length > 0 ? all[all.length - 1] : undefined;
}

/**
 * The gateway's registered callback with `error=<code>`, the request's `state`
 * unchanged and Motir's `iss` (RFC 9207), or null when the request is not the
 * gateway's or does not name exactly its registered callback.
 */
export function gatewaySignInReturnUrl(
  params: AuthorizeParameters,
  code: GatewaySignInRefusal,
): string | null {
  const config = gatewaySiteClientConfig();
  if (!config) return null;
  const query = asSearchParams(params);
  if (last(query, 'client_id') !== GATEWAY_SITE_CLIENT_ID) return null;
  if (last(query, 'redirect_uri') !== config.redirectUri) return null;
  const url = new URL(config.redirectUri);
  url.searchParams.set('error', code);
  const state = last(query, 'state');
  if (state !== undefined) url.searchParams.set('state', state);
  url.searchParams.set('iss', authorizationServerIssuer());
  return url.toString();
}

/**
 * Where a SUSPENDED person on a sign-in or sign-up page goes, read from the
 * page's `next` (Story MOTIR-12632 · Subtask MOTIR-12643): the gateway's
 * callback with `account_suspended` and the request's state when `next` is the
 * gateway's pending request, else null — another arrival, an unconfigured
 * gateway, or a request that does not name the registered callback — and the
 * page says what it says today.
 */
export function gatewaySuspendedReturnUrl(
  next: string | string[] | null | undefined,
): string | null {
  const request = pendingGatewayRequest(next);
  return request ? gatewaySignInReturnUrl(request.query, 'account_suspended') : null;
}

/** A sign-in or sign-up page's gateway arrival, decided on the server. */
export interface GatewayArrival {
  /** The way back without signing in: the registered callback with `access_denied`. */
  wayBackUrl: string;
  /** The pending request, as the page's `next`, for the links between the pages. */
  next: string;
}

/**
 * Whether a sign-in or sign-up page, read from its `next`, wears the gateway's
 * look, and the way back to the gateway WITHOUT signing in (Story MOTIR-12632 ·
 * Subtask MOTIR-12644): the gateway's registered callback with `access_denied`
 * and the request's state.
 *
 * ⚠️ IT IS THE ONE RULE FOR WHEN A PAGE WEARS THE GATEWAY'S LOOK. The look is
 * shown only when this answers, so it never appears without a working way back,
 * and nothing in the page's address can choose where the way back goes: it is
 * the registered callback, or null (another arrival, a changed redirect, an
 * unconfigured gateway) and the page looks as it does for everyone.
 */
export function gatewayArrival(next: string | string[] | null | undefined): GatewayArrival | null {
  const request = pendingGatewayRequest(next);
  if (!request) return null;
  const wayBackUrl = gatewaySignInReturnUrl(request.query, 'access_denied');
  return wayBackUrl ? { wayBackUrl, next: request.next } : null;
}

/** The authorize endpoint's path, as a same-origin destination. */
export const GATEWAY_AUTHORIZE_PATH = `${AUTH_BASE_PATH}/oauth2/authorize`;

/**
 * Whether an in-app destination (a path with its query) is an authorize request
 * from the gateway's website — the destination the two-factor set-up screen
 * must leave by a plain browser navigation, because loading it issues a code.
 */
export function isGatewayAuthorizeDestination(destination: string): boolean {
  let url: URL;
  try {
    url = new URL(destination, 'http://motir.invalid');
  } catch {
    return false;
  }
  if (url.origin !== 'http://motir.invalid' || url.pathname !== GATEWAY_AUTHORIZE_PATH) {
    return false;
  }
  return last(url.searchParams, 'client_id') === GATEWAY_SITE_CLIENT_ID;
}
