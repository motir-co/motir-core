// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import enMessages from '@/messages/en.json';
import { GATEWAY_SITE_CLIENT_ID } from '@/lib/oauth/config';

// A person from the gateway's website keeps their request on every auth page
// (Story MOTIR-12632 · Subtask MOTIR-12643): the links between sign-in, sign-up
// and password reset carry it as PLAIN links, a cancelled Google attempt comes
// back to the page it left, a new account opens the request by one browser
// navigation, and a suspended person leaves for the gateway. Every page is also
// rendered WITHOUT a gateway request, to pin that nothing changes for anyone
// else.

const AUTH = enMessages.auth;

let search = new URLSearchParams();
const push = vi.fn();
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace, prefetch: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => search,
}));

// `next/link` marks its anchors, so a test can tell an in-app link (which Next
// may fetch ahead) from a plain one the browser opens.
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a data-next-link="" href={href} {...rest}>
      {children}
    </a>
  ),
}));

const signInEmail = vi.fn();
const signInSocial = vi.fn();
const signInPasskey = vi.fn();
const signUpEmail = vi.fn();
const verifyTotp = vi.fn();
vi.mock('@/lib/auth/client', () => ({
  signIn: {
    email: (...a: unknown[]) => signInEmail(...a),
    social: (...a: unknown[]) => signInSocial(...a),
    passkey: (...a: unknown[]) => signInPasskey(...a),
  },
  signUp: { email: (...a: unknown[]) => signUpEmail(...a) },
  twoFactor: {
    verifyTotp: (...a: unknown[]) => verifyTotp(...a),
    verifyOtp: vi.fn(),
    verifyBackupCode: vi.fn(),
    sendOtp: vi.fn(),
  },
}));

import { SignInCard } from '@/app/(auth)/sign-in/_components/SignInCard';
import { SignUpCard } from '@/app/(auth)/sign-up/_components/SignUpCard';
import ResetPasswordPage from '@/app/(auth)/reset-password/page';
import NewPasswordPage from '@/app/(auth)/reset-password/new/page';

const NEXT = `/api/auth/oauth2/authorize?${new URLSearchParams({
  response_type: 'code',
  client_id: GATEWAY_SITE_CLIENT_ID,
  redirect_uri: 'https://gateway.example/auth/motir/callback',
  state: 'st-7',
}).toString()}`;
const MCP_NEXT = NEXT.replace(GATEWAY_SITE_CLIENT_ID, 'some-mcp-client');
const RETURN = 'https://gateway.example/auth/motir/callback?error=account_suspended&state=st-7';

/** Every document navigation the page starts, in order. */
let navigations: string[] = [];

beforeEach(() => {
  navigations = [];
  search = new URLSearchParams();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      origin: 'http://localhost:3000',
      assign: (url: string) => navigations.push(url),
      replace: (url: string) => navigations.push(`replace:${url}`),
      set href(url: string) {
        navigations.push(url);
      },
      get href() {
        return 'http://localhost:3000/sign-in';
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/** The `next` a link's address carries, and whether it is a plain link. */
function linkTo(name: string | RegExp) {
  const link = screen.getByRole('link', { name }) as HTMLAnchorElement;
  const url = new URL(link.getAttribute('href')!, 'http://x');
  return {
    path: url.pathname,
    next: url.searchParams.get('next'),
    plain: !link.hasAttribute('data-next-link'),
  };
}

function gotoPasswordStep() {
  fireEvent.change(screen.getByLabelText(AUTH.emailAddress), {
    target: { value: 'ada@example.com' },
  });
  fireEvent.click(screen.getByRole('button', { name: AUTH.continue }));
}

function submitPassword(value = 'correct horse') {
  fireEvent.change(screen.getByLabelText(AUTH.password), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: AUTH.continue }));
}

describe('sign-in with the gateway’s request', () => {
  beforeEach(() => {
    search = new URLSearchParams({ next: NEXT });
  });

  it('“Sign up” and “Forgot password?” keep the request, as plain links', () => {
    renderWithIntl(<SignInCard gatewaySuspendedReturnURL={RETURN} />);
    expect(linkTo(AUTH.signUp)).toEqual({ path: '/sign-up', next: NEXT, plain: true });

    gotoPasswordStep();
    expect(linkTo(AUTH.signUp)).toEqual({ path: '/sign-up', next: NEXT, plain: true });
    expect(linkTo(AUTH.forgotPassword)).toEqual({
      path: '/reset-password',
      next: NEXT,
      plain: true,
    });
  });

  it('Google signs in to the request and comes back here, request intact, if it fails', async () => {
    signInSocial.mockResolvedValue({ data: { url: 'https://accounts.google.com' } });
    renderWithIntl(<SignInCard />);

    fireEvent.click(screen.getByRole('button', { name: AUTH.continueWithGoogle }));

    await waitFor(() => expect(signInSocial).toHaveBeenCalledTimes(1));
    const args = signInSocial.mock.calls[0]![0] as {
      callbackURL: string;
      errorCallbackURL: string;
    };
    expect(args.callbackURL).toBe(NEXT);
    const back = new URL(args.errorCallbackURL, 'http://x');
    expect(back.pathname).toBe('/sign-in');
    expect([...back.searchParams.keys()]).toEqual(['next']);
    expect(back.searchParams.get('next')).toBe(NEXT);
  });

  it('a cancelled Google attempt shows the shipped message, and trying again adds no second error', async () => {
    search = new URLSearchParams({ next: NEXT, error: 'access_denied' });
    signInSocial.mockResolvedValue({ data: {} });
    renderWithIntl(<SignInCard />);

    expect(screen.getByText(AUTH.googleSignInIncomplete)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: AUTH.continueWithGoogle }));
    await waitFor(() => expect(signInSocial).toHaveBeenCalledTimes(1));
    const { errorCallbackURL } = signInSocial.mock.calls[0]![0] as { errorCallbackURL: string };
    expect(new URL(errorCallbackURL, 'http://x').searchParams.has('error')).toBe(false);
  });

  it('a suspended password sign-in leaves for the gateway and says nothing here', async () => {
    signInEmail.mockResolvedValue({ error: { code: 'ACCOUNT_SUSPENDED', status: 403 } });
    renderWithIntl(<SignInCard gatewaySuspendedReturnURL={RETURN} />);
    gotoPasswordStep();
    submitPassword();

    await waitFor(() => expect(navigations).toEqual([RETURN]));
    expect(signInEmail.mock.calls[0]![0]).toMatchObject({ callbackURL: NEXT });
    expect(screen.queryByText(AUTH.accountSuspended)).toBeNull();
  });

  it('a wrong password stays on the page and says what it says today', async () => {
    signInEmail.mockResolvedValue({ error: { code: 'INVALID_EMAIL_OR_PASSWORD', status: 401 } });
    renderWithIntl(<SignInCard gatewaySuspendedReturnURL={RETURN} />);
    gotoPasswordStep();
    submitPassword('wrong');

    expect(await screen.findByText(AUTH.wrongPassword)).toBeTruthy();
    expect(navigations).toEqual([]);
  });

  it('with no return address a suspended person stays here with today’s message', async () => {
    signInEmail.mockResolvedValue({ error: { code: 'ACCOUNT_SUSPENDED', status: 403 } });
    renderWithIntl(<SignInCard />);
    gotoPasswordStep();
    submitPassword();

    expect(await screen.findByText(AUTH.accountSuspended)).toBeTruthy();
    expect(navigations).toEqual([]);
  });

  it('a suspended passkey sign-in leaves for the gateway', async () => {
    signInPasskey.mockResolvedValue({ error: { code: 'ACCOUNT_SUSPENDED', status: 403 } });
    renderWithIntl(<SignInCard gatewaySuspendedReturnURL={RETURN} />);

    fireEvent.click(screen.getByRole('button', { name: AUTH.passkey.signIn }));

    await waitFor(() => expect(navigations).toEqual([RETURN]));
  });

  it('with no return address a suspended passkey or two-factor sign-in stays here and shows the suspension message', async () => {
    signInPasskey.mockResolvedValue({ error: { code: 'ACCOUNT_SUSPENDED', status: 403 } });
    renderWithIntl(<SignInCard />);
    fireEvent.click(screen.getByRole('button', { name: AUTH.passkey.signIn }));
    expect(await screen.findByText(AUTH.accountSuspended)).toBeTruthy();
    cleanup();

    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
    });
    verifyTotp.mockResolvedValue({ error: { code: 'ACCOUNT_SUSPENDED', status: 403 } });
    renderWithIntl(<SignInCard />);
    gotoPasswordStep();
    submitPassword();
    const code = await screen.findByLabelText(AUTH.twoFactor.codeLabel);
    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.twoFactor.verify }));
    expect(await screen.findByText(AUTH.accountSuspended)).toBeTruthy();
    expect(navigations).toEqual([]);
  });

  it('a passkey that matches opens the request once; one that does not stays here', async () => {
    signInPasskey.mockResolvedValueOnce({ data: { session: {} } });
    renderWithIntl(<SignInCard gatewaySuspendedReturnURL={RETURN} />);
    fireEvent.click(screen.getByRole('button', { name: AUTH.passkey.signIn }));
    await waitFor(() => expect(navigations).toEqual([NEXT]));
    cleanup();

    navigations = [];
    signInPasskey.mockResolvedValueOnce({ error: { code: 'PASSKEY_NOT_FOUND' } });
    renderWithIntl(<SignInCard gatewaySuspendedReturnURL={RETURN} />);
    fireEvent.click(screen.getByRole('button', { name: AUTH.passkey.signIn }));
    expect(await screen.findByText(AUTH.passkey.noMatch)).toBeTruthy();
    expect(navigations).toEqual([]);
  });

  it('a suspended person who passes the two-factor step leaves for the gateway', async () => {
    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
    });
    verifyTotp.mockResolvedValue({ error: { code: 'ACCOUNT_SUSPENDED', status: 403 } });
    renderWithIntl(<SignInCard gatewaySuspendedReturnURL={RETURN} />);
    gotoPasswordStep();
    submitPassword();

    const code = await screen.findByLabelText(AUTH.twoFactor.codeLabel);
    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.twoFactor.verify }));

    await waitFor(() => expect(navigations).toEqual([RETURN]));
  });

  it('a right two-factor code opens the request; a wrong one says what it says today', async () => {
    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
    });
    verifyTotp.mockResolvedValueOnce({ error: { code: 'INVALID_CODE' } });
    verifyTotp.mockResolvedValueOnce({ data: { token: 't' } });
    renderWithIntl(<SignInCard gatewaySuspendedReturnURL={RETURN} />);
    gotoPasswordStep();
    submitPassword();

    const code = await screen.findByLabelText(AUTH.twoFactor.codeLabel);
    fireEvent.change(code, { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.twoFactor.verify }));
    expect(await screen.findByText(AUTH.twoFactor.errors.totp)).toBeTruthy();
    expect(navigations).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: AUTH.twoFactor.verify }));
    await waitFor(() => expect(navigations).toEqual([NEXT]));
  });
});

describe('sign-in for everyone else is what it is today', () => {
  it.each([
    ['no next', undefined],
    ['an MCP client', MCP_NEXT],
    ['the CLI', '/device?user_code=ABCD-1234'],
  ])(
    '%s: in-app links at today’s addresses, Google back to this page on failure',
    async (_c, next) => {
      search = new URLSearchParams(next ? { next } : {});
      signInSocial.mockResolvedValue({ data: {} });
      renderWithIntl(<SignInCard />);

      expect(linkTo(AUTH.signUp)).toEqual({ path: '/sign-up', next: null, plain: false });
      fireEvent.click(screen.getByRole('button', { name: AUTH.continueWithGoogle }));
      await waitFor(() => expect(signInSocial).toHaveBeenCalledTimes(1));
      // A failed Google sign-in comes back to this page with its own query
      // (MOTIR-12629), the same for everyone, gateway or not.
      const { errorCallbackURL } = signInSocial.mock.calls[0]![0] as { errorCallbackURL: string };
      const back = new URL(errorCallbackURL, 'http://x');
      expect(back.pathname).toBe('/sign-in');
      expect(back.searchParams.get('next')).toBe(next ?? null);

      gotoPasswordStep();
      expect(linkTo(AUTH.forgotPassword)).toEqual({
        path: '/reset-password',
        next: null,
        plain: false,
      });
    },
  );
});

describe('sign-up with the gateway’s request', () => {
  beforeEach(() => {
    search = new URLSearchParams({ next: NEXT });
  });

  it('“Log in” on both steps and “sign in instead” keep the request, as plain links', async () => {
    signUpEmail.mockResolvedValue({ error: { code: 'USER_ALREADY_EXISTS', message: 'exists' } });
    renderWithIntl(<SignUpCard legal={null} />);
    expect(linkTo(AUTH.logIn)).toEqual({ path: '/sign-in', next: NEXT, plain: true });

    fireEvent.change(screen.getByLabelText(AUTH.emailAddress), {
      target: { value: 'ada@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: AUTH.continue }));
    expect(linkTo(AUTH.logIn)).toEqual({ path: '/sign-in', next: NEXT, plain: true });

    fireEvent.change(screen.getByLabelText(AUTH.password), { target: { value: 'long enough' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.createAccount }));
    // An email that already has an account says what it says today.
    expect(await screen.findByText(AUTH.accountExists)).toBeTruthy();
    expect(linkTo(AUTH.signInInstead)).toEqual({ path: '/sign-in', next: NEXT, plain: true });
    expect(navigations).toEqual([]);
  });

  it('a new account opens the request by ONE browser navigation, never onboarding', async () => {
    signUpEmail.mockResolvedValue({ data: { user: { id: 'u1' } } });
    renderWithIntl(<SignUpCard legal={null} />);
    fireEvent.change(screen.getByLabelText(AUTH.emailAddress), {
      target: { value: 'ada@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: AUTH.continue }));
    fireEvent.change(screen.getByLabelText(AUTH.password), { target: { value: 'long enough' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.createAccount }));

    await waitFor(() => expect(navigations).toEqual([NEXT]));
    expect(signUpEmail.mock.calls[0]![0]).toMatchObject({ callbackURL: NEXT });
    expect(push).not.toHaveBeenCalled();
  });

  it('Google signs up to the request and comes back to sign-up if it fails', async () => {
    signInSocial.mockResolvedValue({ data: {} });
    renderWithIntl(<SignUpCard legal={null} />);
    fireEvent.click(screen.getByRole('button', { name: AUTH.continueWithGoogle }));

    await waitFor(() => expect(signInSocial).toHaveBeenCalledTimes(1));
    const args = signInSocial.mock.calls[0]![0] as {
      callbackURL: string;
      errorCallbackURL: string;
    };
    expect(args.callbackURL).toBe(NEXT);
    const back = new URL(args.errorCallbackURL, 'http://x');
    expect(back.pathname).toBe('/sign-up');
    expect(back.searchParams.get('next')).toBe(NEXT);
  });
});

describe('sign-up for everyone else is what it is today', () => {
  it('in-app links, an in-app landing, Google back to this page on failure', async () => {
    search = new URLSearchParams({ next: MCP_NEXT });
    signUpEmail.mockResolvedValue({ data: { user: { id: 'u1' } } });
    signInSocial.mockResolvedValue({ data: {} });
    renderWithIntl(<SignUpCard legal={null} />);
    expect(linkTo(AUTH.logIn)).toEqual({ path: '/sign-in', next: null, plain: false });

    fireEvent.click(screen.getByRole('button', { name: AUTH.continueWithGoogle }));
    await waitFor(() => expect(signInSocial).toHaveBeenCalledTimes(1));
    // A failed Google sign-in comes back to this page with its own query
    // (MOTIR-12629), the same for everyone, gateway or not.
    const { errorCallbackURL } = signInSocial.mock.calls[0]![0] as { errorCallbackURL: string };
    const back = new URL(errorCallbackURL, 'http://x');
    expect(back.pathname).toBe('/sign-up');
    expect(back.searchParams.get('next')).toBe(MCP_NEXT);

    fireEvent.change(screen.getByLabelText(AUTH.emailAddress), {
      target: { value: 'ada@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: AUTH.continue }));
    fireEvent.change(screen.getByLabelText(AUTH.password), { target: { value: 'long enough' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.createAccount }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(MCP_NEXT));
    expect(navigations).toEqual([]);
  });
});

describe('password reset with the gateway’s request', () => {
  it('the emailed link opens a page that still has the request; both “Back to sign in” keep it', async () => {
    search = new URLSearchParams({ next: NEXT });
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderWithIntl(<ResetPasswordPage />);
    expect(linkTo(AUTH.backToSignIn)).toEqual({ path: '/sign-in', next: NEXT, plain: true });

    fireEvent.change(screen.getByLabelText(AUTH.emailAddress), {
      target: { value: 'ada@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: AUTH.sendResetLink }));

    expect(await screen.findByText(AUTH.checkInbox)).toBeTruthy();
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as { redirectTo: string };
    const redirectTo = new URL(body.redirectTo);
    expect(redirectTo.origin).toBe('http://localhost:3000');
    expect(redirectTo.pathname).toBe('/reset-password/new');
    expect(redirectTo.searchParams.get('next')).toBe(NEXT);
    expect(linkTo(AUTH.backToSignIn)).toEqual({ path: '/sign-in', next: NEXT, plain: true });
  });

  it('the page the link opens keeps it on all three links', async () => {
    search = new URLSearchParams({ next: NEXT, token: 'tok' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    renderWithIntl(<NewPasswordPage />);

    fireEvent.change(screen.getByLabelText(AUTH.newPassword), { target: { value: 'long enough' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.setNewPasswordButton }));
    expect(await screen.findByText(AUTH.passwordUpdated)).toBeTruthy();
    expect(linkTo(AUTH.continueToSignIn)).toEqual({ path: '/sign-in', next: NEXT, plain: true });
    cleanup();

    search = new URLSearchParams({ next: NEXT, error: 'INVALID_TOKEN' });
    renderWithIntl(<NewPasswordPage />);
    expect(screen.getByText(AUTH.linkExpired)).toBeTruthy();
    expect(linkTo(AUTH.requestNewLink)).toEqual({
      path: '/reset-password',
      next: NEXT,
      plain: true,
    });
    expect(linkTo(AUTH.backToSignIn)).toEqual({ path: '/sign-in', next: NEXT, plain: true });
  });

  it('a link found expired on submit goes to the expired state with the request, by the browser', async () => {
    search = new URLSearchParams({ next: NEXT, token: 'tok' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ code: 'INVALID_TOKEN' }), { status: 400 })),
    );
    renderWithIntl(<NewPasswordPage />);
    fireEvent.change(screen.getByLabelText(AUTH.newPassword), { target: { value: 'long enough' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.setNewPasswordButton }));

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(navigations[0]!.startsWith('replace:')).toBe(true);
    const url = new URL(navigations[0]!.slice('replace:'.length), 'http://x');
    expect(url.pathname).toBe('/reset-password/new');
    expect(url.searchParams.get('error')).toBe('INVALID_TOKEN');
    expect(url.searchParams.get('next')).toBe(NEXT);
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('password reset for everyone else is what it is today', () => {
  it('today’s addresses, in-app links and an in-app replace', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderWithIntl(<ResetPasswordPage />);
    expect(linkTo(AUTH.backToSignIn)).toEqual({ path: '/sign-in', next: null, plain: false });
    fireEvent.change(screen.getByLabelText(AUTH.emailAddress), {
      target: { value: 'ada@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: AUTH.sendResetLink }));
    await screen.findByText(AUTH.checkInbox);
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as { redirectTo: string };
    expect(body.redirectTo).toBe('http://localhost:3000/reset-password/new');
    cleanup();

    search = new URLSearchParams({ token: 'tok' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ code: 'INVALID_TOKEN' }), { status: 400 })),
    );
    renderWithIntl(<NewPasswordPage />);
    fireEvent.change(screen.getByLabelText(AUTH.newPassword), { target: { value: 'long enough' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.setNewPasswordButton }));
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith('/reset-password/new?error=INVALID_TOKEN'),
    );
    expect(navigations).toEqual([]);
  });
});
