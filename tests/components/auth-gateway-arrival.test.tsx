// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import enMessages from '@/messages/en.json';
import { GATEWAY_SITE_CLIENT_ID } from '@/lib/oauth/config';
import type { GatewayArrival } from '@/lib/oauth/gatewaySignInReturn';

// What a person from Motir Gateway's website sees on sign-in and sign-up (Story
// MOTIR-12632 · Subtask MOTIR-12644), built to the approved design
// `design/auth/sign-in--gateway-arrival.mock.html`: the way back on the logo
// row, the gateway's heading and line, "Continuing to · Motir Gateway" first in
// the body on every step, loading state and two-factor view, and nothing that
// leads elsewhere. Every surface is also rendered WITHOUT the arrival, to pin
// that nothing changes for anyone else.

const AUTH = enMessages.auth;
const GW = AUTH.gateway;
const TWO = AUTH.twoFactor;

let search = new URLSearchParams();
let suspend = false;
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => {
    // A promise that never settles keeps the form suspended, so the Suspense
    // fallback — the loading state the server sends — is what renders.
    if (suspend) throw new Promise(() => {});
    return search;
  },
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a data-next-link="" href={href} {...rest}>
      {children}
    </a>
  ),
}));

const signInEmail = vi.fn();
vi.mock('@/lib/auth/client', () => ({
  signIn: { email: (...a: unknown[]) => signInEmail(...a), social: vi.fn(), passkey: vi.fn() },
  signUp: { email: vi.fn() },
  twoFactor: {
    verifyTotp: vi.fn(),
    verifyOtp: vi.fn(),
    verifyBackupCode: vi.fn(),
    sendOtp: vi.fn(),
  },
}));

import { SignInCard } from '@/app/(auth)/sign-in/_components/SignInCard';
import { SignUpCard } from '@/app/(auth)/sign-up/_components/SignUpCard';

const NEXT = `/api/auth/oauth2/authorize?${new URLSearchParams({
  response_type: 'code',
  client_id: GATEWAY_SITE_CLIENT_ID,
  redirect_uri: 'https://gateway.example/auth/motir/callback',
  state: 'st-4',
}).toString()}`;
const WAY_BACK = 'https://gateway.example/auth/motir/callback?error=access_denied&state=st-4';
const GATEWAY: GatewayArrival = { wayBackUrl: WAY_BACK, next: NEXT };
const LEGAL = {
  termsUrl: 'https://motir.example/terms',
  privacyUrl: 'https://motir.example/privacy',
};

beforeEach(() => {
  suspend = false;
  search = new URLSearchParams({ next: NEXT });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** The way back: a plain link to the gateway's callback, marked for the logo row. */
function expectWayBack(container: HTMLElement) {
  const link = screen.getByRole('link', { name: GW.wayBack }) as HTMLAnchorElement;
  expect(link.getAttribute('href')).toBe(WAY_BACK);
  expect(link.hasAttribute('data-auth-way-back')).toBe(true);
  expect(link.hasAttribute('data-next-link')).toBe(false);
  // A direct child of what the card renders, ahead of the form, so the layout
  // can put it on the logo's row on every step.
  expect(container.firstElementChild).toBe(link);
}

/** "Continuing to · Motir Gateway, a Motir product", and only one of it. */
function expectDestination() {
  expect(screen.getAllByText(GW.carriedLabel)).toHaveLength(1);
  expect(screen.getByText('Motir Gateway', { selector: 'b' })).toBeTruthy();
}

/** The line's switch link keeps the request, as a plain link. */
function expectSwitch(name: string, path: string) {
  const link = screen.getByRole('link', { name }) as HTMLAnchorElement;
  const url = new URL(link.getAttribute('href')!, 'http://x');
  expect(url.pathname).toBe(path);
  expect(url.searchParams.get('next')).toBe(NEXT);
  expect(link.hasAttribute('data-next-link')).toBe(false);
}

function gotoPasswordStep() {
  fireEvent.change(screen.getByLabelText(AUTH.emailAddress), {
    target: { value: 'ada@example.com' },
  });
  fireEvent.click(screen.getByRole('button', { name: AUTH.continue }));
}

describe('sign-in for a person from the gateway', () => {
  it('shows the way back, the gateway’s heading, line and destination on both steps', () => {
    const { container } = renderWithIntl(<SignInCard gateway={GATEWAY} />);
    for (const step of ['email', 'password']) {
      if (step === 'password') gotoPasswordStep();
      expectWayBack(container);
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(GW.signInHeadline);
      expect(screen.getByText(GW.signInSubhead, { exact: false })).toBeTruthy();
      expect(screen.getByText('New to Motir?', { exact: false })).toBeTruthy();
      expectSwitch('Create an account', '/sign-up');
      expectDestination();
    }
    // What the arrival keeps: the password step's own controls.
    expect(screen.getByRole('button', { name: AUTH.useDifferentEmail })).toBeTruthy();
    expect(screen.getByRole('link', { name: AUTH.forgotPassword })).toBeTruthy();
  });

  it('draws nothing that leads elsewhere', () => {
    renderWithIntl(
      <SignInCard
        gateway={GATEWAY}
        oauthApp={{ name: 'Motir Gateway', verification: { kind: 'registered' } }}
      />,
    );
    for (const step of ['email', 'password']) {
      if (step === 'password') gotoPasswordStep();
      expect(screen.queryByText(AUTH.welcomeBack)).toBeNull();
      expect(screen.queryByText(AUTH.signInSubhead)).toBeNull();
      expect(screen.queryByText(AUTH.planWithAiLead)).toBeNull();
      expect(screen.queryByRole('link', { name: AUTH.planWithAI })).toBeNull();
      expect(screen.queryByText(AUTH.dontHaveAccount, { exact: false })).toBeNull();
      expect(screen.queryByText(enMessages.oauthConsent.signIn.carriedLabel)).toBeNull();
      expect(screen.queryByText(enMessages.oauthConsent.signIn.foot)).toBeNull();
    }
  });

  it('wears the look while loading', () => {
    suspend = true;
    const { container } = renderWithIntl(<SignInCard gateway={GATEWAY} />);
    expectWayBack(container);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(GW.signInHeadline);
    expect(screen.getByText(GW.signInSubhead, { exact: false })).toBeTruthy();
    expectDestination();
  });

  it('keeps the destination on every two-factor view', async () => {
    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
    });
    const { container } = renderWithIntl(<SignInCard gateway={GATEWAY} />);
    gotoPasswordStep();
    fireEvent.change(screen.getByLabelText(AUTH.password), { target: { value: 'correct horse' } });
    fireEvent.click(screen.getByRole('button', { name: AUTH.continue }));

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(TWO.title),
    );
    expectDestination();
    expectWayBack(container);

    fireEvent.click(screen.getByRole('button', { name: TWO.tryAnother }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(TWO.chooseTitle);
    expectDestination();

    fireEvent.click(screen.getByRole('button', { name: new RegExp(TWO.methods.backup.label) }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(TWO.backup.title);
    expectDestination();
  });
});

describe('sign-up for a person from the gateway', () => {
  it('shows the way back, heading, line and destination on both steps, and keeps the notice', () => {
    const { container } = renderWithIntl(<SignUpCard legal={LEGAL} gateway={GATEWAY} />);
    for (const step of ['identity', 'password']) {
      if (step === 'password') gotoPasswordStep();
      expectWayBack(container);
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(GW.signUpHeadline);
      expect(screen.getByText(GW.signUpSubhead, { exact: false })).toBeTruthy();
      expectSwitch('Sign in', '/sign-in');
      expectDestination();
      expect(screen.getByRole('link', { name: /Terms/ })).toBeTruthy();
      expect(screen.queryByText(AUTH.welcomeToMotir)).toBeNull();
      expect(screen.queryByText(AUTH.signUpSubhead)).toBeNull();
      expect(screen.queryByText(AUTH.alreadyHaveAccount, { exact: false })).toBeNull();
    }
    expect(screen.getByRole('button', { name: AUTH.edit })).toBeTruthy();
  });

  it('wears the look while loading, legal notice included', () => {
    suspend = true;
    const { container } = renderWithIntl(<SignUpCard legal={LEGAL} gateway={GATEWAY} />);
    expectWayBack(container);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(GW.signUpHeadline);
    expectDestination();
    expect(screen.getByRole('link', { name: /Privacy/ })).toBeTruthy();
  });
});

describe('every other arrival is unchanged', () => {
  beforeEach(() => {
    search = new URLSearchParams();
  });

  it('sign-in keeps its welcome, footer and Plan with AI, with no way back', () => {
    renderWithIntl(<SignInCard />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(AUTH.welcomeBack);
    expect(screen.getByText(AUTH.dontHaveAccount, { exact: false })).toBeTruthy();
    expect(screen.getByRole('link', { name: AUTH.planWithAI })).toBeTruthy();
    expect(screen.queryByRole('link', { name: GW.wayBack })).toBeNull();
    expect(screen.queryByText(GW.carriedLabel)).toBeNull();
  });

  it('the sign-in loading state is the welcome one', () => {
    suspend = true;
    renderWithIntl(<SignInCard />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(AUTH.welcomeBack);
    expect(screen.queryByText(GW.carriedLabel)).toBeNull();
  });

  it('sign-up keeps its welcome and footer, with no way back, loading or not', () => {
    renderWithIntl(<SignUpCard legal={LEGAL} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(AUTH.welcomeToMotir);
    expect(screen.getByText(AUTH.alreadyHaveAccount, { exact: false })).toBeTruthy();
    expect(screen.queryByRole('link', { name: GW.wayBack })).toBeNull();
    cleanup();
    suspend = true;
    renderWithIntl(<SignUpCard legal={LEGAL} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(AUTH.welcomeToMotir);
  });
});
