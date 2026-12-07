import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GATEWAY_SITE_CALLBACK_PATH,
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import { authorizationServerIssuer, GATEWAY_SITE_CLIENT_ID } from '@/lib/oauth/config';
import {
  GATEWAY_AUTHORIZE_PATH,
  gatewaySignInReturnUrl,
  isGatewayAuthorizeDestination,
} from '@/lib/oauth/gatewaySignInReturn';
import {
  basicCredentials,
  credentialsProveGatewaySite,
  requestProvesGatewaySite,
} from '@/lib/oauth/gatewaySiteSecret';

// The two pure helpers behind the gateway website's sign-in (Story MOTIR-12632 ·
// Subtask MOTIR-12641): the way back to the website without a code, and the one
// check that a request comes from the website's own server. Both read the
// environment and nothing else.

const ORIGIN = 'https://gateway.example';
const CALLBACK = `${ORIGIN}${GATEWAY_SITE_CALLBACK_PATH}`;
const SECRET = 'gateway-secret-0123456789abcdef';

const saved = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  process.env[GATEWAY_SITE_CLIENT_SECRET_ENV] = SECRET;
  process.env[GATEWAY_SITE_ORIGIN_ENV] = ORIGIN;
});
afterEach(() => {
  restore(GATEWAY_SITE_CLIENT_SECRET_ENV, saved.secret);
  restore(GATEWAY_SITE_ORIGIN_ENV, saved.origin);
});

function request(over: Record<string, string> = {}): Record<string, string> {
  return {
    response_type: 'code',
    client_id: GATEWAY_SITE_CLIENT_ID,
    redirect_uri: CALLBACK,
    state: 'st-1',
    ...over,
  };
}

describe('gatewaySignInReturnUrl', () => {
  it('is the configured callback with the reason, the state unchanged and the issuer', () => {
    const url = new URL(gatewaySignInReturnUrl(request(), 'account_suspended')!);
    expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
    expect(url.searchParams.get('error')).toBe('account_suspended');
    expect(url.searchParams.get('state')).toBe('st-1');
    expect(url.searchParams.get('iss')).toBe(authorizationServerIssuer());
    expect(url.searchParams.get('code')).toBeNull();
  });

  it('reads every parameter form: a record, a query string and URLSearchParams', () => {
    const query = new URLSearchParams(request());
    for (const params of [request(), query.toString(), query]) {
      expect(gatewaySignInReturnUrl(params, 'access_denied')).toContain('error=access_denied');
    }
  });

  it('reads a repeat as the provider does — the last one wins', () => {
    const url = gatewaySignInReturnUrl(
      { ...request(), state: ['first', 'second'], ignored: 7 },
      'access_denied',
    );
    expect(new URL(url!).searchParams.get('state')).toBe('second');
  });

  it('leaves the state out when the request carried none', () => {
    const { state: _state, ...withoutState } = request();
    const url = new URL(gatewaySignInReturnUrl(withoutState, 'access_denied')!);
    expect(url.searchParams.has('state')).toBe(false);
  });

  it('⚠️ never sends a person to an address the request chose', () => {
    const overrides: Array<Record<string, string>> = [
      { redirect_uri: 'https://evil.example/auth/motir/callback' },
      { redirect_uri: `${CALLBACK}?x=1` },
      { client_id: 'some-mcp-client' },
    ];
    for (const over of overrides) {
      expect(
        gatewaySignInReturnUrl(request(over), 'access_denied'),
        JSON.stringify(over),
      ).toBeNull();
    }
    const { redirect_uri: _r, ...noRedirect } = request();
    expect(gatewaySignInReturnUrl(noRedirect, 'access_denied')).toBeNull();
  });

  it('is null while the gateway is not configured', () => {
    delete process.env[GATEWAY_SITE_CLIENT_SECRET_ENV];
    expect(gatewaySignInReturnUrl(request(), 'access_denied')).toBeNull();
  });
});

describe('isGatewayAuthorizeDestination', () => {
  const query = new URLSearchParams(request()).toString();

  it('is true for an in-app authorize request from the gateway', () => {
    expect(isGatewayAuthorizeDestination(`${GATEWAY_AUTHORIZE_PATH}?${query}`)).toBe(true);
  });

  it('is false for another client, another path, another origin or nonsense', () => {
    expect(
      isGatewayAuthorizeDestination(
        `${GATEWAY_AUTHORIZE_PATH}?${query.replace(GATEWAY_SITE_CLIENT_ID, 'other')}`,
      ),
    ).toBe(false);
    expect(isGatewayAuthorizeDestination(`/items/MOTIR-1?${query}`)).toBe(false);
    expect(
      isGatewayAuthorizeDestination(`https://evil.example${GATEWAY_AUTHORIZE_PATH}?${query}`),
    ).toBe(false);
    expect(isGatewayAuthorizeDestination('http://[::1')).toBe(false);
  });
});

function basic(id: string, secret: string): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`;
}

describe('basicCredentials', () => {
  it('decodes both parts, form-decoded (RFC 6749 §2.3.1)', () => {
    expect(basicCredentials(basic('motir-gateway', 'a b+c:d'))).toEqual({
      clientId: 'motir-gateway',
      clientSecret: 'a b+c:d',
    });
    const plus = `Basic ${Buffer.from('id:a+b').toString('base64')}`;
    expect(basicCredentials(plus)?.clientSecret).toBe('a b');
  });

  it('is null for no header, another scheme, no separator or bad escapes', () => {
    expect(basicCredentials(null)).toBeNull();
    expect(basicCredentials(undefined)).toBeNull();
    expect(basicCredentials('Bearer abc')).toBeNull();
    expect(basicCredentials(`Basic ${Buffer.from('nocolon').toString('base64')}`)).toBeNull();
    expect(basicCredentials(`Basic ${Buffer.from('id:%E0%A4%A').toString('base64')}`)).toBeNull();
  });
});

describe('credentialsProveGatewaySite', () => {
  it('holds only for the gateway id with the configured secret', () => {
    expect(
      credentialsProveGatewaySite({ clientId: GATEWAY_SITE_CLIENT_ID, clientSecret: SECRET }),
    ).toBe(true);
    for (const c of [
      { clientId: GATEWAY_SITE_CLIENT_ID, clientSecret: 'wrong' },
      { clientId: GATEWAY_SITE_CLIENT_ID, clientSecret: `${SECRET}x` },
      { clientId: GATEWAY_SITE_CLIENT_ID, clientSecret: '' },
      { clientId: GATEWAY_SITE_CLIENT_ID, clientSecret: undefined },
      { clientId: 'other', clientSecret: SECRET },
    ]) {
      expect(credentialsProveGatewaySite(c), JSON.stringify(c)).toBe(false);
    }
    expect(credentialsProveGatewaySite(null)).toBe(false);
  });

  it('is false while the gateway is not configured', () => {
    delete process.env[GATEWAY_SITE_ORIGIN_ENV];
    expect(
      credentialsProveGatewaySite({ clientId: GATEWAY_SITE_CLIENT_ID, clientSecret: SECRET }),
    ).toBe(false);
  });
});

describe('requestProvesGatewaySite', () => {
  const URL_ = 'http://localhost:3000/api/auth/oauth2/token';

  it('reads the Basic header', async () => {
    const req = new Request(URL_, {
      method: 'POST',
      headers: { authorization: basic(GATEWAY_SITE_CLIENT_ID, SECRET) },
    });
    expect(await requestProvesGatewaySite(req)).toBe(true);
  });

  it('reads a form body WITHOUT using it up', async () => {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: GATEWAY_SITE_CLIENT_ID,
      client_secret: SECRET,
    }).toString();
    const req = new Request(URL_, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    expect(await requestProvesGatewaySite(req)).toBe(true);
    expect(await req.text()).toBe(body);
  });

  it('is false for a form naming the client without its secret, JSON, or no body', async () => {
    const naming = new Request(URL_, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `client_id=${GATEWAY_SITE_CLIENT_ID}`,
    });
    expect(await requestProvesGatewaySite(naming)).toBe(false);
    const json = new Request(URL_, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: GATEWAY_SITE_CLIENT_ID, client_secret: SECRET }),
    });
    expect(await requestProvesGatewaySite(json)).toBe(false);
    expect(await requestProvesGatewaySite(new Request(URL_, { method: 'POST' }))).toBe(false);
  });

  it('is false while the gateway is not configured, whatever the request carries', async () => {
    delete process.env[GATEWAY_SITE_CLIENT_SECRET_ENV];
    const req = new Request(URL_, {
      method: 'POST',
      headers: { authorization: basic(GATEWAY_SITE_CLIENT_ID, SECRET) },
    });
    expect(await requestProvesGatewaySite(req)).toBe(false);
  });
});
