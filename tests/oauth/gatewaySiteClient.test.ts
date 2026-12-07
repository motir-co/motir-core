import { afterEach, describe, expect, it } from 'vitest';
import {
  gatewaySiteAuthorizationInFlight,
  gatewaySiteClientConfig,
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import {
  GATEWAY_SITE_CLIENT_ID,
  gatewayResourceUrl,
  mcpResourceUrl,
  resourceUrlForClient,
} from '@/lib/oauth/config';

// The gateway site's client configuration (Story MOTIR-12632 · Subtask
// MOTIR-12640), read from the environment at call time. The flows it enables are
// driven through the real route in `tests/integration/oauth/gatewaySiteClient.test.ts`.

const saved = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

function set(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  set(GATEWAY_SITE_CLIENT_SECRET_ENV, saved.secret);
  set(GATEWAY_SITE_ORIGIN_ENV, saved.origin);
});

describe('gatewaySiteClientConfig', () => {
  it('reads both variables at call time and normalises the origin', () => {
    set(GATEWAY_SITE_CLIENT_SECRET_ENV, ' s3cret ');
    set(GATEWAY_SITE_ORIGIN_ENV, 'https://gateway.example/some/path/');
    expect(gatewaySiteClientConfig()).toEqual({
      secret: 's3cret',
      origin: 'https://gateway.example',
      redirectUri: 'https://gateway.example/auth/motir/callback',
    });
    set(GATEWAY_SITE_ORIGIN_ENV, 'http://localhost:3001');
    expect(gatewaySiteClientConfig()?.redirectUri).toBe(
      'http://localhost:3001/auth/motir/callback',
    );
  });

  it('is null when either is unset or blank, or the origin is unusable', () => {
    const cases: Array<[string | undefined, string | undefined]> = [
      [undefined, 'https://gateway.example'],
      ['s', undefined],
      ['', 'https://gateway.example'],
      ['s', '   '],
      ['s', 'gateway.example'],
      ['s', 'http://gateway.example'],
      ['s', 'ftp://gateway.example'],
    ];
    for (const [secret, origin] of cases) {
      set(GATEWAY_SITE_CLIENT_SECRET_ENV, secret);
      set(GATEWAY_SITE_ORIGIN_ENV, origin);
      expect(gatewaySiteClientConfig(), JSON.stringify([secret, origin])).toBeNull();
    }
  });
});

describe('resourceUrlForClient', () => {
  it('gives the gateway its resource and every other client the MCP', () => {
    expect(resourceUrlForClient(GATEWAY_SITE_CLIENT_ID)).toBe(gatewayResourceUrl());
    expect(resourceUrlForClient('abc')).toBe(mcpResourceUrl());
    expect(resourceUrlForClient(null)).toBe(mcpResourceUrl());
    expect(gatewayResourceUrl()).toMatch(/\/api\/gateway$/);
  });
});

describe('gatewaySiteAuthorizationInFlight', () => {
  it('is false outside an authorization', async () => {
    expect(await gatewaySiteAuthorizationInFlight()).toBe(false);
  });
});
