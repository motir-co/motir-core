import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Fragment, type ReactElement } from 'react';
import { GATEWAY_SITE_CLIENT_ID } from '@/lib/oauth/config';
import {
  GATEWAY_SITE_CALLBACK_PATH,
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import { GATEWAY_AUTHORIZE_PATH } from '@/lib/oauth/gatewaySignInReturn';

// The sign-in and sign-up server shells for a person from the gateway's website
// (Story MOTIR-12632 · Subtask MOTIR-12643): a suspended person whom Google sends
// back with `error=ACCOUNT_SUSPENDED` goes to the gateway's callback before the
// page draws anything, and the sign-in card is handed that same address for the
// password, passkey and two-factor refusals. Tested the way
// `tests/auth/credential-surface-session-gate.test.tsx` tests the shells: call
// the shell, inspect the redirect or the element.

class RedirectError extends Error {
  constructor(public to: string) {
    super(`REDIRECT:${to}`);
  }
}
const redirect = vi.fn((to: string) => {
  throw new RedirectError(to);
});
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

const getSession = vi.fn();
vi.mock('@/lib/auth', () => ({ getSession: () => getSession() }));

vi.mock('@/lib/services/oauthConnectionsService', () => ({
  oauthConnectionsService: {
    clientDisplayName: async () => ({
      name: 'Motir Gateway',
      verification: { kind: 'registered' },
    }),
  },
}));

function SignInCardStub() {
  return null;
}
function SignUpCardStub() {
  return null;
}
vi.mock('@/app/(auth)/sign-in/_components/SignInCard', () => ({ SignInCard: SignInCardStub }));
vi.mock('@/app/(auth)/sign-up/_components/SignUpCard', () => ({ SignUpCard: SignUpCardStub }));

import SignInPage from '@/app/(auth)/sign-in/page';
import SignUpPage from '@/app/(auth)/sign-up/page';
import { UnlinkedLogo } from '@/app/(auth)/_components/UnlinkedLogo';

/**
 * The card a shell draws. For a gateway arrival the shell draws the unlinked
 * logo in front of it (MOTIR-12647); for every other arrival the card alone.
 */
function cardOf(result: unknown): ReactElement<Record<string, unknown>> {
  const element = result as ReactElement<{ children?: ReactElement[] }>;
  if (element.type !== Fragment) return element as ReactElement<Record<string, unknown>>;
  const [logo, card] = element.props.children!;
  expect(logo!.type).toBe(UnlinkedLogo);
  return card as ReactElement<Record<string, unknown>>;
}

const ORIGIN = 'https://gateway.example';
const CALLBACK = `${ORIGIN}${GATEWAY_SITE_CALLBACK_PATH}`;
const NEXT = `${GATEWAY_AUTHORIZE_PATH}?${new URLSearchParams({
  response_type: 'code',
  client_id: GATEWAY_SITE_CLIENT_ID,
  redirect_uri: CALLBACK,
  state: 'st-9',
}).toString()}`;
const MCP_NEXT = NEXT.replace(GATEWAY_SITE_CLIENT_ID, 'some-mcp-client');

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
  getSession.mockResolvedValue(null);
});
afterEach(() => {
  restore(GATEWAY_SITE_CLIENT_SECRET_ENV, saved.secret);
  restore(GATEWAY_SITE_ORIGIN_ENV, saved.origin);
  vi.clearAllMocks();
});

function expectSuspendedReturn(to: string) {
  const url = new URL(to);
  expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
  expect(url.searchParams.get('error')).toBe('account_suspended');
  expect(url.searchParams.get('state')).toBe('st-9');
  expect(url.searchParams.get('code')).toBeNull();
}

type Shell = typeof SignInPage | typeof SignUpPage;
const shells: Array<[string, Shell, () => null]> = [
  ['/sign-in', SignInPage, SignInCardStub],
  ['/sign-up', SignUpPage, SignUpCardStub],
];

describe.each(shells)('%s for a suspended person from the gateway', (_name, Page, Card) => {
  it('sends Google’s ACCOUNT_SUSPENDED back to the gateway before drawing anything', async () => {
    await expect(
      Page({ searchParams: Promise.resolve({ next: NEXT, error: 'ACCOUNT_SUSPENDED' }) }),
    ).rejects.toThrow(RedirectError);
    expect(redirect).toHaveBeenCalledTimes(1);
    expectSuspendedReturn(redirect.mock.calls[0]![0]);
    expect(getSession).not.toHaveBeenCalled();
  });

  it('reads the first of a repeated error, as the page reads every repeat', async () => {
    await expect(
      Page({
        searchParams: Promise.resolve({ next: NEXT, error: ['ACCOUNT_SUSPENDED', 'x'] }),
      }),
    ).rejects.toThrow(RedirectError);
    expectSuspendedReturn(redirect.mock.calls[0]![0]);
  });

  it('draws the page as today for any other Google error', async () => {
    const result = await Page({
      searchParams: Promise.resolve({ next: NEXT, error: 'access_denied' }),
    });
    expect(cardOf(result)).toMatchObject({ type: Card });
    expect(redirect).not.toHaveBeenCalled();
  });

  it('draws the page as today with no address to return to', async () => {
    for (const next of [MCP_NEXT, '/items']) {
      const result = await Page({
        searchParams: Promise.resolve({ next, error: 'ACCOUNT_SUSPENDED' }),
      });
      expect(result, next).toMatchObject({ type: Card });
    }
    delete process.env[GATEWAY_SITE_ORIGIN_ENV];
    const unconfigured = await Page({
      searchParams: Promise.resolve({ next: NEXT, error: 'ACCOUNT_SUSPENDED' }),
    });
    expect(unconfigured).toMatchObject({ type: Card });
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe('/sign-in hands its card the return address', () => {
  it('for the gateway’s request', async () => {
    const result = cardOf(await SignInPage({ searchParams: Promise.resolve({ next: NEXT }) }));
    expectSuspendedReturn(result.props.gatewaySuspendedReturnURL as string);
  });

  it('and null for every other arrival', async () => {
    for (const next of [MCP_NEXT, '/device?user_code=ABCD-1234', undefined]) {
      const result = await SignInPage({ searchParams: Promise.resolve({ next }) });
      expect(result, String(next)).toMatchObject({
        type: SignInCardStub,
        props: { gatewaySuspendedReturnURL: null },
      });
    }
  });
});

// The gateway's look is decided by the shells (Subtask MOTIR-12644): the card
// gets the way back — the registered callback with `access_denied` — and the
// request, or null.
function expectWayBack(gateway: { wayBackUrl: string; next: string } | null) {
  expect(gateway).not.toBeNull();
  const url = new URL(gateway!.wayBackUrl);
  expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
  expect(url.searchParams.get('error')).toBe('access_denied');
  expect(url.searchParams.get('state')).toBe('st-9');
  expect(gateway!.next).toBe(NEXT);
}

describe.each(shells)('%s hands its card the gateway arrival', (_name, Page) => {
  type Arrival = { wayBackUrl: string; next: string } | null;

  it('for the gateway’s request, with the unlinked logo in front of the card', async () => {
    const result = await Page({ searchParams: Promise.resolve({ next: NEXT }) });
    expect((result as ReactElement).type).toBe(Fragment);
    expectWayBack(cardOf(result).props.gateway as Arrival);
  });

  it('and null for another arrival or an unconfigured gateway', async () => {
    for (const next of [MCP_NEXT, '/items', undefined]) {
      // No unlinked logo either: the card alone, as today.
      const result = (await Page({ searchParams: Promise.resolve({ next }) })) as ReactElement<{
        gateway: Arrival;
      }>;
      expect(result.type, String(next)).not.toBe(Fragment);
      expect(result.props.gateway, String(next)).toBeNull();
    }
    // A gateway request with no way back to build: today's look, linked logo.
    delete process.env[GATEWAY_SITE_ORIGIN_ENV];
    const result = (await Page({ searchParams: Promise.resolve({ next: NEXT }) })) as ReactElement<{
      gateway: Arrival;
    }>;
    expect(result.type).not.toBe(Fragment);
    expect(result.props.gateway).toBeNull();
  });
});

describe('/sign-in names the app another way for the gateway', () => {
  it('skips the generic connecting-an-app lookup for the gateway’s request', async () => {
    const result = cardOf(await SignInPage({ searchParams: Promise.resolve({ next: NEXT }) }));
    expect(result.props.oauthApp).toBeNull();
  });

  it('still names an MCP client', async () => {
    const result = (await SignInPage({ searchParams: Promise.resolve({ next: MCP_NEXT }) })) as {
      props: { oauthApp: unknown };
    };
    expect(result.props.oauthApp).not.toBeNull();
  });
});
