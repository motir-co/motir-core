import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// "Continue with Motir" under BOTH limiters at their production values (Story
// MOTIR-12632 · Subtask MOTIR-12645). Every person who signs in to the gateway
// reaches Motir's token and revoke endpoints through ONE address: the
// gateway's server. This suite holds the story's promise for that address,
// end to end through the real auth route: a stranger naming the gateway with a
// wrong secret is refused like any caller, and inside the same minute the
// website's own 300 exchanges and 300 sign-outs all go through.
//
// Nothing here turns a limiter off. The switch both limiters read
// (`E2E_DISABLE_RATE_LIMIT`) is REMOVED before Better-Auth loads, because it
// freezes its own limiter's on/off when `@/lib/auth` is imported, and an
// earlier file in the same worker may have set it.
vi.hoisted(() => {
  delete process.env['E2E_DISABLE_RATE_LIMIT'];
  for (const name of [
    'MOTIR_OAUTH_TOKEN_RATE_LIMIT',
    'MOTIR_GATEWAY_TOKEN_RATE_LIMIT',
    'MOTIR_GATEWAY_REVOKE_RATE_LIMIT',
  ]) {
    delete process.env[name];
  }
});

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000', 'x-forwarded-proto': 'http' }),
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));

const { db } = await import('@/lib/db');
const { truncateAuthTables, truncateRateLimitCounters } = await import('../../helpers/db');
const { __resetSharedRateLimitStoreForTest } = await import('@/lib/rateLimit/store');
const { pinSharedRateLimitStoreDeadline } = await import('../../helpers/rateLimitStore');
const { configureGateway } = await import('../../helpers/gatewayTokens');
const { freshIp, pkce, signIn } = await import('../../helpers/oauthFlow');
const { gatewayCode, gatewayExchange, gatewayPost, gatewayRevoke, tokensOf } =
  await import('../../helpers/gatewayFlow');

/** The gateway website's server: the one address every sign-in comes from. */
const WEBSITE_IP = '203.0.113.77';
/** Somewhere else on the internet, naming the gateway without its secret. */
const OUTSIDE_IP = '192.0.2.66';
const BURST = 300;
/** More than any per-address budget the two limiters keep, so the loop ends. */
const FLOOD_CAP = 400;

beforeEach(async () => {
  await truncateAuthTables();
  await truncateRateLimitCounters();
  __resetSharedRateLimitStoreForTest();
  pinSharedRateLimitStoreDeadline();
  configureGateway();
});
afterAll(async () => {
  await db.$disconnect();
});

/** Send `send` from the outside address until it is refused; how many it took. */
async function floodUntilRefused(send: () => Promise<Response>): Promise<number> {
  for (let i = 1; i <= FLOOD_CAP; i += 1) {
    const res = await send();
    if (res.status === 429) {
      // Motir's limiter answers `Retry-After`, Better-Auth's `X-Retry-After`.
      const wait = res.headers.get('Retry-After') ?? res.headers.get('X-Retry-After');
      expect(Number(wait), [...res.headers].join(' ')).toBeGreaterThanOrEqual(1);
      return i;
    }
    // A wrong secret is never served, whatever the limiter says.
    expect(res.status, await res.clone().text()).not.toBe(200);
  }
  throw new Error(`the outside address was never refused in ${FLOOD_CAP} requests`);
}

/** Run `work` over `items`, `width` at a time, keeping every answer. */
async function inWaves<T, R>(items: T[], width: number, work: (t: T) => Promise<R>) {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += width) {
    out.push(...(await Promise.all(items.slice(i, i + width).map(work))));
  }
  return out;
}

describe('the gateway website under both limiters at their production values', () => {
  it('refuses an outside address naming the gateway with a wrong secret, and lets the website’s 300 exchanges and 300 revokes through in the same minute', async () => {
    // The people: one signed-in person going through authorize 300 times, each
    // from a browser address of its own, as 300 sign-ins would.
    const { cookie } = await signIn();
    const codes = await inWaves(
      Array.from({ length: BURST }, () => pkce()),
      20,
      (keys) => gatewayCode(cookie, keys, freshIp()),
    );

    const started = Date.now();

    // 1. The stranger, first: token and revoke, client id right, secret wrong.
    const tokenTries = await floodUntilRefused(() =>
      gatewayPost(
        'token',
        [
          ['grant_type', 'refresh_token'],
          ['refresh_token', 'not-a-token'],
        ],
        'not-the-secret',
        OUTSIDE_IP,
      ),
    );
    const revokeTries = await floodUntilRefused(() =>
      gatewayRevoke('not-a-token', OUTSIDE_IP, 'not-the-secret'),
    );
    expect(tokenTries).toBeGreaterThan(1);
    expect(revokeTries).toBeGreaterThan(1);

    // 2. The website's one address: 300 exchanges, then 300 sign-outs.
    const exchanges = await inWaves(codes, 25, ({ code, keys }) =>
      gatewayExchange(code, keys.verifier, WEBSITE_IP),
    );
    expect(exchanges.filter((r) => r.status === 429)).toHaveLength(0);
    const tokens = await Promise.all(exchanges.map(tokensOf));
    expect(new Set(tokens.map((t) => t.refresh_token)).size).toBe(BURST);

    const revokes = await inWaves(tokens, 25, (t) => gatewayRevoke(t.refresh_token, WEBSITE_IP));
    expect(revokes.filter((r) => r.status === 429)).toHaveLength(0);
    expect(revokes.map((r) => r.status)).toEqual(Array(BURST).fill(200));

    // "Inside the same minute": the whole measured part fits in one window.
    expect(Date.now() - started).toBeLessThan(60_000);
  }, 180_000);
});
