import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A Motir that comes up WITHOUT its gateway settings (Story MOTIR-12632 ·
// Subtask MOTIR-12645). The gateway website is switched on by two variables,
// its client secret and its origin; a deployment missing either must treat it
// as a client that does not exist — while every other way into Motir, the MCP
// connection above all, carries on as before.
//
// Each case first makes a live token pair the real way, with the gateway
// configured. Then the variable goes, the module graph is dropped
// (`vi.resetModules`) and the auth and gateway routes are loaded again, as a
// restarted server would load them, and the pair is tried against that Motir.
vi.hoisted(() => {
  process.env['E2E_DISABLE_RATE_LIMIT'] = '1';
});

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000', 'x-forwarded-proto': 'http' }),
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));

const { truncateAuthTables } = await import('../../helpers/db');
const { GATEWAY_TEST_ORIGIN, GATEWAY_TEST_SECRET, configureGateway, setGatewayEnv } =
  await import('../../helpers/gatewayTokens');

/** Everything a test drives, loaded fresh from the current environment. */
async function loadMotir() {
  const flow = await import('../../helpers/gatewayFlow');
  const oauth = await import('../../helpers/oauthFlow');
  const { db } = await import('@/lib/db');
  return { ...flow, ...oauth, db };
}

const loaded: Array<{ $disconnect(): Promise<void> }> = [];
beforeEach(async () => {
  await truncateAuthTables();
  configureGateway();
  vi.resetModules();
});
afterAll(async () => {
  configureGateway();
  for (const db of loaded) await db.$disconnect();
});

const SWITCHES = [
  {
    name: 'its client secret',
    off: () => setGatewayEnv(undefined, GATEWAY_TEST_ORIGIN),
  },
  {
    name: 'its origin',
    off: () => setGatewayEnv(GATEWAY_TEST_SECRET, undefined),
  },
];

describe.each(SWITCHES)('a Motir started without the gateway’s $name', ({ off }) => {
  it('refuses the live pair and any new sign-in, and keeps the MCP working', async () => {
    // Before: the gateway configured, a person continued to it.
    const before = await loadMotir();
    loaded.push(before.db);
    const person = await before.continuedToGateway();
    expect((await before.readAccount(person.tokens.access_token)).status).toBe(200);

    // The restart without the variable.
    off();
    vi.resetModules();
    const after = await loadMotir();
    loaded.push(after.db);

    // The access token no longer reads the account; nothing says why.
    const read = await after.readAccount(person.tokens.access_token);
    expect(read.status).toBe(401);
    expect(read.body.code).toBe('unauthorized');

    // The refresh token renews nothing.
    const renewed = await after.gatewayRefresh(person.tokens.refresh_token);
    expect(renewed.status).not.toBe(200);
    expect((await after.oauthErrorOf(renewed)).error).toBeTruthy();

    // A new sign-in is not handed a code for the gateway's callback.
    const res = await after.gatewayAuthorize(after.gatewayQuery(), person.cookie);
    const at = res.headers.get('location');
    if (at) {
      const back = new URL(at, after.BASE);
      expect(back.searchParams.get('code')).toBeNull();
    } else {
      expect(res.status).toBeGreaterThanOrEqual(400);
    }

    // The MCP connection, registered and exchanged now, works as before.
    const clientId = await after.registeredClientId();
    const keys = after.pkce();
    const connected = await after.connect({ clientId, keys });
    const mcp = await after.exchange(clientId, connected.code, keys.verifier);
    expect(mcp.access_token).toBeTruthy();
    expect(mcp.refresh_token).toBeTruthy();
  });
});
