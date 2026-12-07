import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import type { BetterAuthPlugin } from 'better-auth';
import { getOAuthProviderApi, type OAuthOptions, type Scope } from '@better-auth/oauth-provider';
import { isCimdClientIdUrlCandidate } from '@better-auth/cimd';
import {
  GATEWAY_SITE_CLIENT_ID,
  oauthErrorPageUrl,
  resourceUrlForClient,
} from '@/lib/oauth/config';
import { ensureGatewaySiteClient } from '@/lib/oauth/gatewaySiteClient';
import {
  isAllowedRedirectUri,
  isLoopbackRedirect,
  matchesRegisteredRedirect,
} from '@/lib/oauth/redirectPolicy';
import { currentConsentConnection } from '@/lib/oauth/consentContext';

// Motir's policy IN FRONT OF `@better-auth/oauth-provider` (MOTIR-6982).
//
// The provider implements the RFCs; it does not know which client may ask for
// which of Motir's two resources, or which redirects Motir will honour. The
// checks it cannot express through its options run here, as `before` hooks on
// its own endpoints, so they hold on every request whichever door it came
// through:
//
//   1. REGISTRATION (RFC 7591) — every `redirect_uris` entry must be `https` or
//      loopback `http` (`lib/oauth/redirectPolicy.ts`), and a registration whose
//      redirects are ALL loopback is declared `application_type: native` when it
//      named none, which is what better-auth 1.7 needs to accept them. The provider's schema also
//      admits custom schemes, which any installed app can claim, and so would
//      hand an authorization code to whoever registered the scheme first.
//      Refused `invalid_redirect_uri`, the RFC 7591 §3.2.2 code.
//   2. AUTHORIZATION (RFC 8707) — `resource` is REQUIRED and must be the ONE
//      resource the client may ask for: the gateway account resource for the
//      gateway's site (`motir-gateway`, MOTIR-12640), the MCP's URL for every
//      other client (`resourceUrlForClient`). Every value counts — a repeated
//      `resource`, and a POST's form body, which is what the provider reads on a
//      POST whatever the query says. The provider checks `resource` only at the
//      token endpoint, and only
//      when one is sent, so without this a code could be minted for no resource
//      or for any. Refused `invalid_target`: back to the client's redirect when
//      that redirect is one the client registered (RFC 6749 §4.1.2.1), and to
//      Better-Auth's error page otherwise — an unverified redirect is never
//      followed, which is the open-redirect rule.
//      BEFORE that, a request whose CLIENT is unknown or disabled, or whose
//      `redirect_uri` that client never registered, is shown Motir's own
//      refused-request page (`/oauth/error`, MOTIR-6985) — the one state with no
//      trustworthy address to send an error to. The provider would refuse both
//      too, to Better-Auth's bare `/api/auth/error`; this says it in words.
//      The client is resolved the way the provider resolves it, so a client
//      that names itself by an HTTPS URL (a Client ID Metadata Document,
//      MOTIR-7173) is DISCOVERED here — fetched, validated and recorded — rather
//      than refused for having no row yet. A document Motir cannot use is
//      refused onto the same page, with the plugin's reason.
//      The gateway's site skips consent, so it may not ask for it either:
//      `prompt=consent` from it goes back to its callback `invalid_request`.
//   3. CONSENT (MOTIR-6983) — an ACCEPTING `/oauth2/consent` is honoured only
//      from inside `oauthConnectionsService.approveConsent`, which has recorded
//      the connection (workspace, project, grant) the consent binds to. Posted
//      directly, it would mint a code bound to nothing, so it is refused
//      `access_denied`. Declining writes nothing and stays open to anyone.
//   4. TOKEN (MOTIR-12640) — the same client-to-resource rule on the code
//      exchange and on renewal, over every `resource` value in the form (the
//      provider reads only the last on a renewal). Refused `invalid_target`.
//   5. THE GATEWAY'S SITE, everywhere it is named (authorize, token, revoke,
//      introspect) — its `oauth_client` row is brought in line with its
//      configuration first (`lib/oauth/gatewaySiteClient.ts`), and when it is
//      NOT configured it is an unknown client, even if an earlier configuration
//      left a row: the refused-request page at authorize, `invalid_client` at
//      the others.
//
// PKCE (S256 only, `plain` refused) is the provider's own: public clients always
// require it, and its query schema rejects any method but `S256`.

const REGISTER_PATH = '/oauth2/register';
const AUTHORIZE_PATH = '/oauth2/authorize';
const CONSENT_PATH = '/oauth2/consent';
const TOKEN_PATH = '/oauth2/token';
/** The client-authenticated endpoints that are not the token endpoint. */
const CLIENT_PATHS = new Set(['/oauth2/revoke', '/oauth2/introspect']);

export type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

interface RegisteredClient {
  redirectUris?: string[] | null;
  disabled?: boolean | null;
}

function hostOf(uri: string | undefined): string | null {
  if (!uri) return null;
  try {
    return new URL(uri).host;
  } catch {
    return null;
  }
}

/**
 * The client the request names, resolved as the provider resolves it: a stored
 * client by its id, or — for an HTTPS `client_id` — the Client ID Metadata
 * Document discovery the cimd plugin contributes, which fetches, validates and
 * records it (throwing an `APIError` when the document cannot be used).
 */
async function resolveClient(ctx: HookContext, clientId: string): Promise<RegisteredClient | null> {
  if (!isCimdClientIdUrlCandidate(clientId)) {
    return ctx.context.adapter.findOne<RegisteredClient>({
      model: 'oauthClient',
      where: [{ field: 'clientId', value: clientId }],
    });
  }
  const provider = ctx.context.getPlugin('oauth-provider') as {
    options: OAuthOptions<Scope[]>;
  } | null;
  if (!provider) return null;
  return getOAuthProviderApi(ctx, provider.options).getClient(clientId);
}

/** The plugin's own words for why a document was refused, for the error page. */
function refusalDetail(err: { body?: unknown }): string | undefined {
  const body = err.body as { error_description?: unknown } | undefined;
  return typeof body?.error_description === 'string' ? body.error_description : undefined;
}

function refusedRegistration(description: string): APIError {
  return new APIError('BAD_REQUEST', {
    error: 'invalid_redirect_uri',
    error_description: description,
  });
}

/** A parameter as the provider reads it: a string, or the last of a repeat. */
export function single(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const last = value[value.length - 1];
    return typeof last === 'string' ? last : undefined;
  }
  return undefined;
}

/** Every non-empty `resource` value in a parsed parameter. */
function resourceValues(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

function isPost(ctx: HookContext): boolean {
  const method = (ctx as { method?: string }).method ?? ctx.request?.method;
  return method?.toUpperCase() === 'POST';
}

/**
 * The parameters the provider's authorize step will read, exactly as it picks
 * them: a request to the endpoint itself reads its FORM BODY on a POST and its
 * query otherwise; a step the provider dispatches internally — after consent,
 * after sign-in — carries settings and the stored query, which it reads whatever
 * the outer request's method (its `getAuthorizationRequestParameters`).
 * `direct` says whether the parameters came from the request on the wire.
 */
export function authorizeParameters(ctx: HookContext): {
  params: Record<string, unknown>;
  direct: boolean;
} {
  const settings = (ctx as { authorizeSettings?: { isAuthorize?: boolean } }).authorizeSettings;
  const direct = settings === undefined;
  const fromBody = isPost(ctx) && (settings ?? { isAuthorize: true }).isAuthorize === true;
  const params = ((fromBody ? ctx.body : ctx.query) ?? {}) as Record<string, unknown>;
  return { params, direct };
}

/** Every `resource` in the raw request — the URL's query on a GET, the form
 * body on a POST — which a parsed record may have folded to its last value. */
async function rawResourceValues(ctx: HookContext): Promise<string[]> {
  const request = ctx.request;
  if (!request) return [];
  if (!isPost(ctx)) {
    try {
      return new URL(request.url).searchParams.getAll('resource').filter(Boolean);
    } catch {
      return [];
    }
  }
  const type = request.headers.get('content-type')?.toLowerCase() ?? '';
  if (!type.includes('application/x-www-form-urlencoded')) return [];
  try {
    return new URLSearchParams(await request.clone().text()).getAll('resource').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The `client_id` a client-authenticated request is made as: HTTP Basic's user
 * (RFC 6749 §2.3.1, form-encoded), else the body's `client_id`. Only used to
 * pick the rule; the provider authenticates the client itself.
 */
export function requestClientId(ctx: HookContext): string | undefined {
  const authorization = ctx.request?.headers.get('authorization');
  const basic = authorization?.match(/^Basic\s+(\S+)$/i)?.[1];
  if (basic) {
    try {
      const decoded = Buffer.from(basic, 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      if (separator > 0) {
        return decodeURIComponent(decoded.slice(0, separator).replace(/\+/g, ' '));
      }
    } catch {
      // Malformed: the provider refuses it in its own words.
    }
  }
  return single((ctx.body as Record<string, unknown> | undefined)?.client_id);
}

/** Whether the gateway's site exists right now — bringing its row in line with
 * the configuration when it does (`lib/oauth/gatewaySiteClient.ts`). */
async function gatewaySiteConfigured(ctx: HookContext): Promise<boolean> {
  return ensureGatewaySiteClient(ctx.context.secretConfig);
}

function unknownClient(): APIError {
  return new APIError('UNAUTHORIZED', {
    error: 'invalid_client',
    error_description: 'unknown client',
  });
}

function errorUrl(base: string, params: Record<string, string | undefined>): string {
  const url = new URL(base);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
  }
  return url.toString();
}

// Annotated, not inferred: the inferred type names `better-call`, which this
// module does not import, and the app's declaration emit refuses it (TS2742 —
// the same reason `authOptions` in ./index.ts is annotated).
export function mcpOAuthPolicy(): BetterAuthPlugin {
  return {
    id: 'mcp-oauth-policy',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === REGISTER_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const body = (ctx.body ?? {}) as {
              redirect_uris?: unknown;
              application_type?: unknown;
            };
            const uris = body.redirect_uris;
            if (!Array.isArray(uris)) return; // the provider's own schema answers this
            const refused = uris.find(
              (uri) => typeof uri !== 'string' || !isAllowedRedirectUri(uri),
            );
            if (refused !== undefined) {
              throw refusedRegistration(
                'redirect_uris must use https, or http on a loopback host (localhost, 127.0.0.1, [::1])',
              );
            }
            // better-auth 1.7 validates a redirect against the client's
            // `application_type`, defaulting an absent one to `web` (OpenID DCR),
            // and a `web` client may not register a loopback `http` redirect. A
            // native MCP client — Claude Code, any CLI — registers exactly that and
            // usually sends no `application_type`, so on 1.7 it would be refused
            // where 1.6.11 registered it (MOTIR-7171). A registration whose every
            // redirect is loopback IS a native client (RFC 8252 §7.3), so it is
            // declared one; anything the caller stated is left as stated.
            if (
              body.application_type === undefined &&
              uris.length > 0 &&
              uris.every(isLoopbackRedirect)
            ) {
              return { context: { body: { ...body, application_type: 'native' } } };
            }
          }),
        },
        {
          matcher: (ctx) => ctx.path === AUTHORIZE_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            // On a POST the provider reads the FORM BODY and ignores the query,
            // so the body is what is judged (MOTIR-12640).
            const { params, direct } = authorizeParameters(ctx);
            const clientId = single(params.client_id);
            const redirectUri = single(params.redirect_uri);
            const state = single(params.state);
            const isGatewaySite = clientId === GATEWAY_SITE_CLIENT_ID;
            if (isGatewaySite && !(await gatewaySiteConfigured(ctx))) {
              throw ctx.redirect(oauthErrorPageUrl('invalid_client'));
            }
            let client: RegisteredClient | null = null;
            try {
              client = clientId ? await resolveClient(ctx, clientId) : null;
            } catch (err) {
              // Only discovery throws: the document was unreachable, too slow,
              // too big, a redirect, not JSON, at a non-public address, or
              // invalid — or the fetch budget is spent. Never followed onward.
              // (`isAPIError`, not `instanceof`: the plugin throws better-call's
              // class, a different constructor from the one imported here.)
              if (!isAPIError(err) || !clientId) throw err;
              throw ctx.redirect(
                oauthErrorPageUrl('client_metadata', hostOf(clientId), refusalDetail(err)),
              );
            }
            if (!client || client.disabled) {
              throw ctx.redirect(oauthErrorPageUrl('invalid_client'));
            }
            const redirectTrusted =
              !!redirectUri && matchesRegisteredRedirect(client.redirectUris ?? [], redirectUri);
            if (!redirectTrusted) {
              throw ctx.redirect(oauthErrorPageUrl('invalid_redirect', hostOf(redirectUri)));
            }
            // The redirect is the client's own, checked above: every refusal
            // from here goes back to it (RFC 6749 §4.1.2.1).
            const refuse = (error: string, description: string) =>
              ctx.redirect(
                errorUrl(redirectUri!, {
                  error,
                  error_description: description,
                  state,
                  iss: ctx.context.baseURL,
                }),
              );
            const allowed = resourceUrlForClient(clientId);
            const resources = [
              ...resourceValues(params.resource),
              ...(direct ? await rawResourceValues(ctx) : []),
            ];
            if (resources.length === 0) throw refuse('invalid_target', 'resource is required');
            if (resources.some((resource) => resource !== allowed)) {
              throw refuse('invalid_target', `resource must be ${allowed}`);
            }
            // The gateway's site never sees a consent screen, so it may not ask
            // for one (OIDC Core §3.1.2.6: a prompt the server cannot honour).
            const prompt = single(params.prompt)?.split(' ') ?? [];
            if (isGatewaySite && prompt.includes('consent')) {
              throw refuse('invalid_request', 'prompt=consent is not supported for this client');
            }
          }),
        },
        {
          matcher: (ctx) => ctx.path === CONSENT_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const body = (ctx.body ?? {}) as { accept?: unknown };
            if (body.accept !== true) return; // a refusal records nothing
            if (currentConsentConnection() !== null) return;
            throw new APIError('FORBIDDEN', {
              error: 'access_denied',
              error_description: 'Consent is recorded through the Motir consent screen',
            });
          }),
        },
        {
          matcher: (ctx) => ctx.path === TOKEN_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const clientId = requestClientId(ctx);
            if (!clientId) return; // the provider refuses a request with no client
            if (clientId === GATEWAY_SITE_CLIENT_ID && !(await gatewaySiteConfigured(ctx))) {
              throw unknownClient();
            }
            const allowed = resourceUrlForClient(clientId);
            const resources = [
              ...resourceValues((ctx.body as Record<string, unknown> | undefined)?.resource),
              ...(await rawResourceValues(ctx)),
            ];
            // None named: the provider binds the token to the resources the code
            // or refresh token already carries, which this rule admitted.
            if (resources.some((resource) => resource !== allowed)) {
              throw new APIError('BAD_REQUEST', {
                error: 'invalid_target',
                error_description: `resource must be ${allowed}`,
              });
            }
          }),
        },
        {
          matcher: (ctx) => CLIENT_PATHS.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            if (requestClientId(ctx) !== GATEWAY_SITE_CLIENT_ID) return;
            if (!(await gatewaySiteConfigured(ctx))) throw unknownClient();
          }),
        },
      ],
    },
  };
}
