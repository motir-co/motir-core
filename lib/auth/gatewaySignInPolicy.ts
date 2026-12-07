import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { getOAuthProviderApi, type OAuthOptions, type Scope } from '@better-auth/oauth-provider';
import { GATEWAY_SITE_CLIENT_ID } from '@/lib/oauth/config';
import { gatewaySiteClientConfig } from '@/lib/oauth/gatewaySiteClient';
import { GATEWAY_AUTHORIZE_PATH, gatewaySignInReturnUrl } from '@/lib/oauth/gatewaySignInReturn';
import { basicCredentials, credentialsProveGatewaySite } from '@/lib/oauth/gatewaySiteSecret';
import { userRepository } from '@/lib/repositories/userRepository';
import { UserNotFoundError } from '@/lib/users/errors';
import { authorizeParameters, single, type HookContext } from './mcpOAuthPolicy';

// Who may sign in to the gateway's website (Story MOTIR-12632 · Subtask
// MOTIR-12641). `mcpOAuthPolicy` decides WHICH CLIENT may ask for what; this
// decides which PERSON gets a code or tokens for the one first-party client,
// `motir-gateway`. Every other client — MCP clients, the CLI, Motir's own pages —
// is untouched: each hook returns at once for them.
//
// It is its own plugin, after `mcpOAuthPolicy` and before the provider, so the
// client and its redirect are already checked when it runs, and so the MCP
// policy's hook list — which `tests/oauth/mcpOAuthPolicyHooks.test.ts` reads by
// position — is unchanged.
//
// ── AT AUTHORIZE ─────────────────────────────────────────────────────────────
// The person is the one in the session the provider would issue the code for
// (no session: the provider sends them to sign-in, as today). The provider also
// RESUMES authorize by itself straight after a sign-in (its after-hook on the
// session cookie) and after consent; both are internal dispatches that run these
// same hooks, so one check covers every way in. Parameters are read exactly where
// the provider reads them (`authorizeParameters`): a POST's form body, else the
// query.
//
//   1. Suspended → back to the gateway's callback with `account_suspended` and
//      the request's state (`gatewaySignInReturnUrl`). No code is stored.
//   2. Held by a two-factor rule (required and not compliant, the rule
//      `assertTwoFactorCompliance` applies) → Motir's set-up screen, carrying the
//      whole authorize request back as `next`. That helper redirects the way a
//      page does, so the rule is applied here from `isHeldByTwoFactorRule` instead.
//
// ── AT EXCHANGE AND RENEWAL ──────────────────────────────────────────────────
// Before the provider touches the code or refresh token. Checking after is too
// late: `setSuspended` deletes the person's sessions, so the provider would
// answer a code issued just before with "session no longer exists", not with
// the reason. In order:
//
//   1. The request must PROVE the website's secret (`gatewaySiteSecret`). An
//      unproven caller gets the provider's own answer, so it can never learn
//      that a person is suspended or held.
//   2. The person is read from the stored code or refresh token WITHOUT using it
//      up. Unknown, expired or used grants, and a person who no longer exists,
//      are left to the provider's own answer.
//   3. Suspended → 400 invalid_grant `account_suspended`; held → 400
//      invalid_grant `two_factor_required`. A suspended person who is also held
//      is told `account_suspended`. Nothing stored changes, so once the
//      suspension is lifted or two-factor is set up the same refresh token
//      renews.
//
// A read that fails throws, and a thrown hook gives no token.

const AUTHORIZE_PATH = '/oauth2/authorize';
const TOKEN_PATH = '/oauth2/token';

/** Why an exchange or renewal is refused (the `error_description`). */
export type GatewayGrantRefusal = 'account_suspended' | 'two_factor_required';

type PersonState = 'ok' | 'gone' | GatewayGrantRefusal;

/** Suspension first, then the two-factor rule. */
/**
 * The page gate's module, loaded when a request needs it. It imports
 * `next/navigation` and `@/proxy` at module scope, and this plugin is part of
 * `@/lib/auth`, which everything imports: a static import would put those in
 * every importer's graph (`tests/auth/session-request-memo.test.ts` renders that
 * graph under `react-server`, where `next/navigation` cannot load).
 */
const twoFactorGate = () => import('@/lib/auth/twoFactorGate');

async function personState(userId: string): Promise<PersonState> {
  const user = await userRepository.findById(userId);
  if (!user) return 'gone';
  if (user.suspendedAt) return 'account_suspended';
  try {
    const { isHeldByTwoFactorRule } = await twoFactorGate();
    if (await isHeldByTwoFactorRule(userId)) return 'two_factor_required';
  } catch (err) {
    if (err instanceof UserNotFoundError) return 'gone';
    throw err;
  }
  return 'ok';
}

/** The parameters as a query string, every repeat kept. */
function toQuery(params: Record<string, unknown>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (typeof v === 'string') query.append(name, v);
    }
  }
  return query.toString();
}

/**
 * Answer with a navigation the way the provider does (`handleRedirect`): a
 * browser `fetch` — a sign-in form resuming authorize — gets `{ redirect, url }`
 * to follow; a navigation gets a 302.
 */
function navigate(ctx: HookContext, url: string) {
  const fromFetch = ctx.request?.headers.get('sec-fetch-mode') === 'cors';
  const acceptJson = ctx.headers?.get('accept')?.includes('application/json');
  if (fromFetch || acceptJson) return ctx.json({ redirect: true, url });
  throw ctx.redirect(url);
}

function refuseGrant(reason: GatewayGrantRefusal): APIError {
  return new APIError('BAD_REQUEST', { error: 'invalid_grant', error_description: reason });
}

/** The provider's options, to hash a grant exactly as it stores one. Its
 *  absence is a wiring fault, and a thrown hook gives no token. */
function providerOptions(ctx: HookContext): OAuthOptions<Scope[]> {
  const provider = ctx.context.getPlugin('oauth-provider') as {
    options: OAuthOptions<Scope[]>;
  } | null;
  if (!provider) throw new Error('gatewaySignInPolicy needs the oauth-provider plugin');
  return provider.options;
}

/** The person an unexpired, unused code for the gateway was issued to. */
async function codeHolder(ctx: HookContext, code: string): Promise<string | null> {
  const opts = providerOptions(ctx);
  const identifier = await getOAuthProviderApi(ctx, opts).hashToken(code, 'authorization_code');
  const verification = await ctx.context.internalAdapter.findVerificationValue(identifier);
  if (!verification || verification.expiresAt < new Date()) return null;
  let value: { type?: unknown; userId?: unknown; query?: { client_id?: unknown } };
  try {
    value = JSON.parse(verification.value) as typeof value;
  } catch {
    return null;
  }
  if (value.type !== 'authorization_code') return null;
  if (value.query?.client_id !== GATEWAY_SITE_CLIENT_ID) return null;
  return typeof value.userId === 'string' ? value.userId : null;
}

/** The person an unexpired, unrevoked refresh token of the gateway belongs to. */
async function refreshHolder(ctx: HookContext, token: string): Promise<string | null> {
  const opts = providerOptions(ctx);
  const stored = await getOAuthProviderApi(ctx, opts).hashToken(token, 'refresh_token');
  const row = await ctx.context.adapter.findOne<{
    clientId: string;
    userId: string;
    expiresAt: Date;
    revoked?: Date | null;
  }>({ model: 'oauthRefreshToken', where: [{ field: 'token', value: stored }] });
  if (!row || row.clientId !== GATEWAY_SITE_CLIENT_ID) return null;
  if (row.revoked || row.expiresAt < new Date()) return null;
  return row.userId;
}

export function gatewaySignInPolicy(): BetterAuthPlugin {
  return {
    id: 'gateway-sign-in-policy',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === AUTHORIZE_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const { params } = authorizeParameters(ctx);
            if (single(params.client_id) !== GATEWAY_SITE_CLIENT_ID) return;
            if (!gatewaySiteClientConfig()) return;
            const session = await getSessionFromCtx(ctx);
            if (!session) return;
            const state = await personState(session.user.id);
            if (state === 'account_suspended') {
              const url = gatewaySignInReturnUrl(params, 'account_suspended');
              // Null only for a redirect the MCP policy already refused.
              if (url) return navigate(ctx, url);
              return;
            }
            if (state === 'two_factor_required') {
              const { safeNextPath, TWO_FACTOR_REQUIRED_PATH } = await twoFactorGate();
              const next = safeNextPath(`${GATEWAY_AUTHORIZE_PATH}?${toQuery(params)}`);
              return navigate(ctx, `${TWO_FACTOR_REQUIRED_PATH}?next=${encodeURIComponent(next)}`);
            }
          }),
        },
        {
          matcher: (ctx) => ctx.path === TOKEN_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const body = (ctx.body ?? {}) as Record<string, unknown>;
            const authorization =
              ctx.request?.headers.get('authorization') ?? ctx.headers?.get('authorization');
            const credentials = basicCredentials(authorization) ?? {
              clientId: single(body.client_id),
              clientSecret: single(body.client_secret),
            };
            if (!credentialsProveGatewaySite(credentials)) return;

            const grantType = single(body.grant_type);
            let userId: string | null = null;
            if (grantType === 'authorization_code') {
              const code = single(body.code);
              if (code) userId = await codeHolder(ctx, code);
            } else if (grantType === 'refresh_token') {
              const token = single(body.refresh_token);
              if (token) userId = await refreshHolder(ctx, token);
            }
            if (!userId) return;

            const state = await personState(userId);
            if (state === 'account_suspended' || state === 'two_factor_required') {
              throw refuseGrant(state);
            }
          }),
        },
      ],
    },
  };
}
