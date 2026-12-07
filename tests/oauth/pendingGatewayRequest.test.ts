import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GATEWAY_SITE_CLIENT_ID } from '@/lib/oauth/config';
import {
  GATEWAY_SITE_CALLBACK_PATH,
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import {
  GATEWAY_AUTHORIZE_PATH,
  gatewayArrival,
  gatewaySuspendedReturnUrl,
} from '@/lib/oauth/gatewaySignInReturn';
import {
  pendingGatewayRequest,
  withPendingGatewayRequest,
} from '@/lib/oauth/pendingGatewayRequest';

// Knowing a person on the auth pages came from the gateway's website, and
// carrying that on (Story MOTIR-12632 · Subtask MOTIR-12643).

const ORIGIN = 'https://gateway.example';
const CALLBACK = `${ORIGIN}${GATEWAY_SITE_CALLBACK_PATH}`;

function query(over: Record<string, string> = {}): string {
  return new URLSearchParams({
    response_type: 'code',
    client_id: GATEWAY_SITE_CLIENT_ID,
    redirect_uri: CALLBACK,
    state: 'st-1',
    code_challenge: 'abc',
    ...over,
  }).toString();
}

const NEXT = `${GATEWAY_AUTHORIZE_PATH}?${query()}`;

describe('pendingGatewayRequest', () => {
  it('answers the request for the gateway client’s authorize destination', () => {
    expect(pendingGatewayRequest(NEXT)).toEqual({ next: NEXT, query: query() });
    // Next hands a repeated key over as an array; the first value is the one.
    expect(pendingGatewayRequest([NEXT, '/items'])).toEqual({ next: NEXT, query: query() });
  });

  it('answers nothing for anything else', () => {
    const cases: Array<string | string[] | null | undefined> = [
      undefined,
      null,
      '',
      [],
      '/items/MOTIR-1',
      '/workbench?client_id=motir-gateway',
      `https://evil.example${NEXT}`,
      `//evil.example${NEXT}`,
      `${GATEWAY_AUTHORIZE_PATH}?${query({ client_id: 'some-mcp-client' })}`,
      `${GATEWAY_AUTHORIZE_PATH}x?${query()}`,
      `${GATEWAY_AUTHORIZE_PATH}?state=${GATEWAY_SITE_CLIENT_ID}`,
      `/sign-in?next=${encodeURIComponent(NEXT)}`,
      // The provider reads the LAST of a repeat: the first naming the gateway
      // is not enough.
      `${NEXT}&client_id=some-mcp-client`,
    ];
    for (const next of cases) {
      expect(pendingGatewayRequest(next), JSON.stringify(next)).toBeNull();
    }
  });
});

describe('withPendingGatewayRequest', () => {
  const request = pendingGatewayRequest(NEXT);

  it('puts the request in the page’s next, keeping and replacing what it had', () => {
    const plain = new URL(withPendingGatewayRequest('/sign-up', request), 'http://x');
    expect(plain.pathname).toBe('/sign-up');
    expect(plain.searchParams.get('next')).toBe(NEXT);

    const withQuery = new URL(
      withPendingGatewayRequest('/reset-password/new?error=INVALID_TOKEN&next=/items', request),
      'http://x',
    );
    expect(withQuery.pathname).toBe('/reset-password/new');
    expect(withQuery.searchParams.get('error')).toBe('INVALID_TOKEN');
    expect(withQuery.searchParams.getAll('next')).toEqual([NEXT]);
  });

  it('round-trips: the page it builds carries the same request', () => {
    const page = new URL(withPendingGatewayRequest('/sign-in', request), 'http://x');
    expect(pendingGatewayRequest(page.searchParams.get('next'))).toEqual(request);
  });

  it('leaves the path unchanged without a request', () => {
    expect(withPendingGatewayRequest('/sign-in', null)).toBe('/sign-in');
    expect(withPendingGatewayRequest('/reset-password/new?error=INVALID_TOKEN', null)).toBe(
      '/reset-password/new?error=INVALID_TOKEN',
    );
  });
});

describe('gatewaySuspendedReturnUrl', () => {
  const saved = {
    secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
    origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
  };
  function restore(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  beforeEach(() => {
    process.env[GATEWAY_SITE_CLIENT_SECRET_ENV] = 'gateway-secret-0123456789abcdef';
    process.env[GATEWAY_SITE_ORIGIN_ENV] = ORIGIN;
  });
  afterEach(() => {
    restore(GATEWAY_SITE_CLIENT_SECRET_ENV, saved.secret);
    restore(GATEWAY_SITE_ORIGIN_ENV, saved.origin);
  });

  it('is the gateway’s callback with account_suspended and the request’s state', () => {
    const url = new URL(gatewaySuspendedReturnUrl(NEXT)!);
    expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
    expect(url.searchParams.get('error')).toBe('account_suspended');
    expect(url.searchParams.get('state')).toBe('st-1');
    expect(url.searchParams.get('code')).toBeNull();
  });

  it('is null for another arrival, a foreign redirect, or an unconfigured gateway', () => {
    expect(gatewaySuspendedReturnUrl(undefined)).toBeNull();
    expect(gatewaySuspendedReturnUrl('/items')).toBeNull();
    expect(
      gatewaySuspendedReturnUrl(
        `${GATEWAY_AUTHORIZE_PATH}?${query({ redirect_uri: 'https://evil.example/cb' })}`,
      ),
    ).toBeNull();
    delete process.env[GATEWAY_SITE_ORIGIN_ENV];
    expect(gatewaySuspendedReturnUrl(NEXT)).toBeNull();
  });

  // Subtask MOTIR-12644: the one rule for the gateway's look.
  it('gatewayArrival is the way back with access_denied and the request', () => {
    const arrival = gatewayArrival([NEXT, '/items'])!;
    const url = new URL(arrival.wayBackUrl);
    expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('st-1');
    expect(arrival.next).toBe(NEXT);
  });

  it('gatewayArrival is null without both the request and a way back', () => {
    expect(gatewayArrival(undefined)).toBeNull();
    expect(gatewayArrival('/items')).toBeNull();
    expect(
      gatewayArrival(
        `${GATEWAY_AUTHORIZE_PATH}?${query({ redirect_uri: 'https://evil.example/cb' })}`,
      ),
    ).toBeNull();
    delete process.env[GATEWAY_SITE_ORIGIN_ENV];
    expect(gatewayArrival(NEXT)).toBeNull();
  });
});
