import { positiveIntEnv, type RateLimitBudget } from '@/lib/api/v1/rateLimit';

// The app-level BUDGETS (Subtask 8.5.9 / MOTIR-1165) — how many requests each
// surface class gets per window.
//
// ⚠️ ONE STORE, SEVERAL BUDGETS. `/api/v1` keeps its own
// `MOTIR_API_V1_RATE_LIMIT` / `_WINDOW_MS`; the surfaces below get their own
// names. Sharing the counter table is not sharing the ceiling — an internal
// service-to-service caller and an anonymous public writer have nothing in
// common except the mechanism (ADR §6).
//
// Every budget is env-configurable so a self-hoster's ceiling need not be Motir
// Cloud's, and so a test can shrink the window instead of waiting a minute. A
// malformed value falls back to the documented default rather than disabling the
// limiter (`positiveIntEnv`) — a limiter that a typo can switch off is not a
// limiter.
//
// The defaults are chosen to be invisible to a human and obstructive to a
// script. They are first-line abuse guards, not capacity planning: Better-Auth
// keeps its own tighter per-endpoint rules on top (`lib/auth/index.ts`), and the
// two layers are additive by design.

/** Sign-in / sign-up: a person mistypes a password a few times, a script does not. */
export const DEFAULT_AUTH_RATE_LIMIT = 20;
export const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Password reset: tighter and over a much longer window, because each accepted
 * request sends an EMAIL. The cost of abuse here is our sending reputation, not
 * just CPU, and nobody legitimately needs five reset links an hour.
 */
export const DEFAULT_PASSWORD_RESET_RATE_LIMIT = 5;
export const DEFAULT_PASSWORD_RESET_RATE_LIMIT_WINDOW_MS = 3_600_000;

/**
 * The OAuth server's dynamic-registration and token POSTs (MOTIR-6982), per IP.
 * Sized for a SHARED origin rather than a person: claude.ai registers and
 * refreshes on behalf of every one of its users from a handful of egress
 * addresses, so a person-sized ceiling would turn one busy minute into a wave of
 * failed connections. Still far below what a registration flood needs, and each
 * token POST must carry a live code or refresh token to do anything at all.
 */
export const DEFAULT_OAUTH_REGISTER_RATE_LIMIT = 60;
export const DEFAULT_OAUTH_REGISTER_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_OAUTH_TOKEN_RATE_LIMIT = 300;
export const DEFAULT_OAUTH_TOKEN_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * The gateway website's own shares (MOTIR-12641). Every person who signs in to
 * the website renews and signs out through ONE server, so these are sized for a
 * whole population behind one caller rather than for one address: a request
 * counts here only when it proves the website's client secret.
 */
export const DEFAULT_GATEWAY_TOKEN_RATE_LIMIT = 600;
export const DEFAULT_GATEWAY_TOKEN_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_GATEWAY_REVOKE_RATE_LIMIT = 600;
export const DEFAULT_GATEWAY_REVOKE_RATE_LIMIT_WINDOW_MS = 60_000;

/** Unauthenticated public writes: tighter than auth — no account stands behind them. */
export const DEFAULT_PUBLIC_WRITE_RATE_LIMIT = 10;
export const DEFAULT_PUBLIC_WRITE_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Following / subscribing (Story 8.9 · Subtask 8.9.5). Sized like the password
 * reset rather than like a public write, and for the same reason: an accepted
 * email opt-in SENDS AN EMAIL to an address the caller supplied, so the cost of
 * abuse is our sending reputation rather than CPU. Nobody legitimately follows
 * five projects a minute from one address.
 *
 * The account follow/unfollow toggle shares the budget. It sends nothing, but
 * separating them would buy a second env var and a second thing to reason
 * about for a control a person presses once.
 */
export const DEFAULT_PUBLIC_FOLLOW_RATE_LIMIT = 5;
export const DEFAULT_PUBLIC_FOLLOW_RATE_LIMIT_WINDOW_MS = 600_000;

/**
 * A Visitor's READS of a public project in the real app (Story MOTIR-6170 ·
 * MOTIR-6642) — per IP, because a Visitor needs no account. Sized for a person
 * paging a board: opening a view costs one page request plus a handful of
 * client fetches (the board's columns, a tree level, the next page of a list),
 * so a reader clicking steadily through eight views makes a few dozen reads a
 * minute. 120 leaves that reader several times their pace while a crawler
 * walking every item of a large project is stopped within the first minute.
 */
export const DEFAULT_PUBLIC_READ_RATE_LIMIT = 120;
export const DEFAULT_PUBLIC_READ_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * AI: a distinct budget because the resource being protected is MONEY, not
 * capacity — every call costs real tokens at a model provider, so one runaway
 * loop is a bill rather than an outage.
 */
export const DEFAULT_AI_RATE_LIMIT = 30;
export const DEFAULT_AI_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * The JOB-TOKEN read-backs a running planning job makes (`/api/internal/ai/*`,
 * MOTIR-8423). The money is spent at motir-ai's model provider, which a job's
 * credits already stop (MOTIR-7719), so this ceiling only has to bound a runaway
 * loop — not meter a walk. One walk reads dozens of times a minute and one person
 * runs several at once (measured: 59, 132 and 86 reads in consecutive minutes), so
 * the 30/min interactive allowance failed a plan whose target read fell on the
 * wrong second.
 *
 * ⚠️ PER JOB since MOTIR-8604 (Story MOTIR-8548): `MOTIR_AI_INTERNAL_RATE_LIMIT`
 * sizes ONE job's bucket (`ai:job`, keyed on the token's `jobKey`), so two jobs of
 * one person each get it and a runaway job cannot drain its siblings. A token
 * minted before the `jobKey` claim (MOTIR-8599) falls back to the old
 * `(workspace, user)` bucket at this same budget. Every read-back also spends the
 * workspace's shared agent ceiling (`DEFAULT_AGENT_WORKSPACE_RATE_LIMIT`).
 *
 * The arithmetic: 600/min = 10 reads/s per job, ~4.5× the highest measured
 * minute (132). A MOTIR-7719 walk of ~64 required reads uses about a tenth of
 * it. Fifty concurrent jobs of one workspace at their measured ~100/min fit
 * inside the 12 000 ceiling with MCP traffic beside them. The story's sizing
 * task confirms it.
 */
export const DEFAULT_AI_INTERNAL_RATE_LIMIT = 600;
export const DEFAULT_AI_INTERNAL_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * GENERATION: the same money, a much bigger unit of it (MOTIR-2597).
 *
 * A chat turn is one sentence in and one reply out. A plan generation, a story
 * expansion, a re-plan, a repository audit is a long job at many times the token
 * cost — so the two cannot honestly share a ceiling. Sharing `ai:chat`'s 30/min
 * would mean the expensive door's allowance is set by what is comfortable for the
 * cheap one.
 *
 * A third of the chat budget, over the same window: a person triggering ten
 * generations in a minute is already going faster than any of them can finish
 * (each takes tens of seconds and the UI streams it), while a loop pointed at
 * `plan/generate` is stopped at ten rather than at whatever the provider will
 * sell. Env-configurable like every other budget, and over the SAME shared
 * counter — a separate scope is a separate bucket, not a separate store (ADR §6).
 */
export const DEFAULT_AI_GENERATE_RATE_LIMIT = 10;
export const DEFAULT_AI_GENERATE_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * The MCP transport (`POST /api/mcp`, MOTIR-2610) — a VOLUME ceiling on a
 * surface whose legitimate caller is itself a script.
 *
 * ⚠️ Read this next to `ai:generate`, because the two are doing different jobs
 * on the same endpoint. `/api/mcp` multiplexes every tool through ONE address,
 * so a guard at the transport cannot tell a `get_work_item` from an
 * `expand_item` — and the money is not in the request count, it is in the two
 * tools that submit a model job. Those draw `ai:generate` at the DISPATCH seam
 * (`lib/mcp/rateLimitGate.ts`), keyed identically to the browser's own door. So
 * what is left for the transport is the cheap-but-not-free class the other
 * scopes cover: reads, transitions, sprint writes, an agent's polling loop.
 *
 * Hence a ceiling far above `/api/v1`'s 60: an agent is EXPECTED to loop. One
 * logical CLI operation is already several POSTs (an `initialize`, an
 * `initialized` notification, then the call), a `motir run` makes tens of them,
 * and a 429 in the middle of an unattended run is an outage of the product, not
 * a defence of it. No human is on this surface at all, so the number is not
 * "what is comfortable for a human".
 *
 * ⚠️ PER AGENT, not per person (MOTIR-8601). The bucket is keyed on the
 * presented CREDENTIAL's fingerprint, so `MOTIR_MCP_RATE_LIMIT` is a budget per
 * credential: the tenth MCP client one person runs gets the same allowance as
 * the first. It was per `(workspace, user)` at 300/min until Story MOTIR-8548,
 * which is what starved several concurrent agents of one person. What minting a
 * credential must not widen is held by the workspace ceiling below, not here.
 *
 * The arithmetic: 600/min = 10/s per agent, twice the old whole-user 300. A
 * `motir run` makes tens of POSTs a minute (`initialize` + notification + call
 * per operation), so one agent keeps an order of magnitude of headroom while a
 * runaway retry loop is still bounded. A starting value: the story's sizing
 * task confirms or moves it from its runs.
 */
export const DEFAULT_MCP_RATE_LIMIT = 600;
export const DEFAULT_MCP_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * The per-WORKSPACE agent-volume ceiling (`agent:workspace`, MOTIR-8601) — one
 * bucket every agent-volume request in a workspace spends beside its own
 * per-agent limb: every MCP request and every authenticated `/api/v1` request.
 * Minting another credential adds a per-agent bucket and NO ceiling, so this is
 * the number a tenant cannot buy past.
 *
 * The arithmetic: 12 000/min = 200 req/s per workspace — 20 agents at their full
 * 600/min, or 200 agents at a steady 60/min. That is ≈ 40 % of one `app`
 * instance's ~500 req/s target (MOTIR-8536), so one tenant cannot take an
 * instance alone. A starting value the sizing task confirms or moves.
 */
export const DEFAULT_AGENT_WORKSPACE_RATE_LIMIT = 12_000;
export const DEFAULT_AGENT_WORKSPACE_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Attachment uploads, per signed-in user. The numbers are the ones the
 * per-process throttle in `attachmentsService` advertised before MOTIR-2598
 * moved it onto the shared store — carried over unchanged so the migration
 * changes WHERE the count lives, not what it permits.
 */
export const DEFAULT_UPLOAD_RATE_LIMIT = 10;
export const DEFAULT_UPLOAD_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Public-project submissions, per submitting ACCOUNT — the second limb behind
 * the IP-keyed public-write guard, over a much longer window because each
 * accepted submission lands a row in someone else's triage queue.
 *
 * Also carried over unchanged from the per-process throttle MOTIR-2598 replaced.
 */
export const DEFAULT_PUBLIC_SUBMIT_RATE_LIMIT = 5;
export const DEFAULT_PUBLIC_SUBMIT_RATE_LIMIT_WINDOW_MS = 600_000;

function budget(
  limitEnv: string,
  windowEnv: string,
  limitDefault: number,
  windowDefault: number,
): RateLimitBudget {
  return {
    limit: positiveIntEnv(limitEnv, limitDefault),
    windowMs: positiveIntEnv(windowEnv, windowDefault),
  };
}

/** Sign-in and sign-up, keyed per IP and per submitted identifier. */
export function authBudget(): RateLimitBudget {
  return budget(
    'MOTIR_AUTH_RATE_LIMIT',
    'MOTIR_AUTH_RATE_LIMIT_WINDOW_MS',
    DEFAULT_AUTH_RATE_LIMIT,
    DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  );
}

/** Password-reset REQUESTS (the email-sending ones). */
export function passwordResetBudget(): RateLimitBudget {
  return budget(
    'MOTIR_PASSWORD_RESET_RATE_LIMIT',
    'MOTIR_PASSWORD_RESET_RATE_LIMIT_WINDOW_MS',
    DEFAULT_PASSWORD_RESET_RATE_LIMIT,
    DEFAULT_PASSWORD_RESET_RATE_LIMIT_WINDOW_MS,
  );
}

/** OAuth dynamic client registration (RFC 7591), per IP. */
export function oauthRegisterBudget(): RateLimitBudget {
  return budget(
    'MOTIR_OAUTH_REGISTER_RATE_LIMIT',
    'MOTIR_OAUTH_REGISTER_RATE_LIMIT_WINDOW_MS',
    DEFAULT_OAUTH_REGISTER_RATE_LIMIT,
    DEFAULT_OAUTH_REGISTER_RATE_LIMIT_WINDOW_MS,
  );
}

/** The OAuth token endpoint — code exchange and refresh — per IP. */
export function oauthTokenBudget(): RateLimitBudget {
  return budget(
    'MOTIR_OAUTH_TOKEN_RATE_LIMIT',
    'MOTIR_OAUTH_TOKEN_RATE_LIMIT_WINDOW_MS',
    DEFAULT_OAUTH_TOKEN_RATE_LIMIT,
    DEFAULT_OAUTH_TOKEN_RATE_LIMIT_WINDOW_MS,
  );
}

/** The gateway website's token share: code exchanges and renewals it proves. */
export function gatewayTokenBudget(): RateLimitBudget {
  return budget(
    'MOTIR_GATEWAY_TOKEN_RATE_LIMIT',
    'MOTIR_GATEWAY_TOKEN_RATE_LIMIT_WINDOW_MS',
    DEFAULT_GATEWAY_TOKEN_RATE_LIMIT,
    DEFAULT_GATEWAY_TOKEN_RATE_LIMIT_WINDOW_MS,
  );
}

/** The gateway website's revoke share: the sign-outs it proves. */
export function gatewayRevokeBudget(): RateLimitBudget {
  return budget(
    'MOTIR_GATEWAY_REVOKE_RATE_LIMIT',
    'MOTIR_GATEWAY_REVOKE_RATE_LIMIT_WINDOW_MS',
    DEFAULT_GATEWAY_REVOKE_RATE_LIMIT,
    DEFAULT_GATEWAY_REVOKE_RATE_LIMIT_WINDOW_MS,
  );
}

/** Internet-facing writes on public projects and public requests. */
export function publicFollowBudget(): RateLimitBudget {
  return budget(
    'MOTIR_PUBLIC_FOLLOW_RATE_LIMIT',
    'MOTIR_PUBLIC_FOLLOW_RATE_LIMIT_WINDOW_MS',
    DEFAULT_PUBLIC_FOLLOW_RATE_LIMIT,
    DEFAULT_PUBLIC_FOLLOW_RATE_LIMIT_WINDOW_MS,
  );
}

/** A Visitor's reads of a public project, keyed per IP (`publicReadGuard`). */
export function publicReadBudget(): RateLimitBudget {
  return budget(
    'MOTIR_PUBLIC_READ_RATE_LIMIT',
    'MOTIR_PUBLIC_READ_RATE_LIMIT_WINDOW_MS',
    DEFAULT_PUBLIC_READ_RATE_LIMIT,
    DEFAULT_PUBLIC_READ_RATE_LIMIT_WINDOW_MS,
  );
}

export function publicWriteBudget(): RateLimitBudget {
  return budget(
    'MOTIR_PUBLIC_WRITE_RATE_LIMIT',
    'MOTIR_PUBLIC_WRITE_RATE_LIMIT_WINDOW_MS',
    DEFAULT_PUBLIC_WRITE_RATE_LIMIT,
    DEFAULT_PUBLIC_WRITE_RATE_LIMIT_WINDOW_MS,
  );
}

/** The AI surfaces — `/api/ai/*` (per user + workspace) and `/api/internal/ai/*`. */
export function aiBudget(): RateLimitBudget {
  return budget(
    'MOTIR_AI_RATE_LIMIT',
    'MOTIR_AI_RATE_LIMIT_WINDOW_MS',
    DEFAULT_AI_RATE_LIMIT,
    DEFAULT_AI_RATE_LIMIT_WINDOW_MS,
  );
}

/** The job-token read-backs of a running planning job — see `DEFAULT_AI_INTERNAL_RATE_LIMIT`. */
export function aiInternalBudget(): RateLimitBudget {
  return budget(
    'MOTIR_AI_INTERNAL_RATE_LIMIT',
    'MOTIR_AI_INTERNAL_RATE_LIMIT_WINDOW_MS',
    DEFAULT_AI_INTERNAL_RATE_LIMIT,
    DEFAULT_AI_INTERNAL_RATE_LIMIT_WINDOW_MS,
  );
}

/** The job-SUBMITTING `/api/ai/*` surfaces — generation, expansion, re-plan, audit. */
export function aiGenerateBudget(): RateLimitBudget {
  return budget(
    'MOTIR_AI_GENERATE_RATE_LIMIT',
    'MOTIR_AI_GENERATE_RATE_LIMIT_WINDOW_MS',
    DEFAULT_AI_GENERATE_RATE_LIMIT,
    DEFAULT_AI_GENERATE_RATE_LIMIT_WINDOW_MS,
  );
}

/** The MCP transport — every `POST /api/mcp`, per presented credential (MOTIR-8601). */
export function mcpBudget(): RateLimitBudget {
  return budget(
    'MOTIR_MCP_RATE_LIMIT',
    'MOTIR_MCP_RATE_LIMIT_WINDOW_MS',
    DEFAULT_MCP_RATE_LIMIT,
    DEFAULT_MCP_RATE_LIMIT_WINDOW_MS,
  );
}

/** The per-workspace agent-volume ceiling — see `DEFAULT_AGENT_WORKSPACE_RATE_LIMIT`. */
export function agentWorkspaceBudget(): RateLimitBudget {
  return budget(
    'MOTIR_AGENT_WORKSPACE_RATE_LIMIT',
    'MOTIR_AGENT_WORKSPACE_RATE_LIMIT_WINDOW_MS',
    DEFAULT_AGENT_WORKSPACE_RATE_LIMIT,
    DEFAULT_AGENT_WORKSPACE_RATE_LIMIT_WINDOW_MS,
  );
}

/** Attachment uploads, keyed per signed-in user (`attachmentsService`). */
export function uploadBudget(): RateLimitBudget {
  return budget(
    'MOTIR_UPLOAD_RATE_LIMIT',
    'MOTIR_UPLOAD_RATE_LIMIT_WINDOW_MS',
    DEFAULT_UPLOAD_RATE_LIMIT,
    DEFAULT_UPLOAD_RATE_LIMIT_WINDOW_MS,
  );
}

/** Public-project submissions, keyed per submitting account (`publicProjectsService`). */
export function publicSubmitBudget(): RateLimitBudget {
  return budget(
    'MOTIR_PUBLIC_SUBMIT_RATE_LIMIT',
    'MOTIR_PUBLIC_SUBMIT_RATE_LIMIT_WINDOW_MS',
    DEFAULT_PUBLIC_SUBMIT_RATE_LIMIT,
    DEFAULT_PUBLIC_SUBMIT_RATE_LIMIT_WINDOW_MS,
  );
}
