// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import enMessages from '@/messages/en.json';

// MOTIR-12629 — a cancelled or failed "Continue with Google" used to land on
// Better-Auth's own `/api/auth/error` page, because the button passed no
// `errorCallbackURL`. Both cards already read `?error=` to say "did not finish";
// nothing sent the person back with it. These render the CARDS (the route
// `page.tsx` files are server shells) and assert both halves: what the button
// asks Better-Auth to come back to, and what the page says when it does.

let searchParams = new URLSearchParams();
const social = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => searchParams,
}));

vi.mock('@/lib/auth/client', () => ({
  signIn: { email: vi.fn(), social: (...args: unknown[]) => social(...args) },
  signUp: { email: vi.fn() },
}));

import { SignInCard } from '@/app/(auth)/sign-in/_components/SignInCard';
import { SignUpCard } from '@/app/(auth)/sign-up/_components/SignUpCard';

const AUTH = enMessages.auth;

beforeEach(() => {
  searchParams = new URLSearchParams();
  // A pending promise: the browser would be navigating to Google now.
  social.mockReset().mockReturnValue(new Promise(() => {}));
});

afterEach(() => {
  cleanup();
});

function pressGoogle(): void {
  fireEvent.click(screen.getByRole('button', { name: AUTH.continueWithGoogle }));
}

describe('/sign-in — where a failed Google sign-in comes back to (MOTIR-12629)', () => {
  it('asks Better-Auth to return a failure to /sign-in with the same next', () => {
    searchParams = new URLSearchParams({ next: '/items/MOTIR-7' });
    renderWithIntl(<SignInCard oauthApp={null} />);

    pressGoogle();

    expect(social).toHaveBeenCalledTimes(1);
    expect(social.mock.calls[0]![0]).toMatchObject({
      provider: 'google',
      callbackURL: '/items/MOTIR-7',
      errorCallbackURL: '/sign-in?next=%2Fitems%2FMOTIR-7',
    });
  });

  it('a retry after a failure does not carry the old error back', () => {
    searchParams = new URLSearchParams({
      next: '/items/MOTIR-7',
      error: 'access_denied',
      error_description: 'The user denied the request',
    });
    renderWithIntl(<SignInCard oauthApp={null} />);

    pressGoogle();

    expect(social.mock.calls[0]![0]).toMatchObject({
      errorCallbackURL: '/sign-in?next=%2Fitems%2FMOTIR-7',
    });
  });

  it('with no next, a failure still comes back to /sign-in', () => {
    renderWithIntl(<SignInCard oauthApp={null} />);

    pressGoogle();

    expect(social.mock.calls[0]![0]).toMatchObject({ errorCallbackURL: '/sign-in' });
  });

  it('says "did not finish" when Google was cancelled', () => {
    searchParams = new URLSearchParams({ next: '/items/MOTIR-7', error: 'access_denied' });
    renderWithIntl(<SignInCard oauthApp={null} />);

    expect(screen.getByText(AUTH.googleSignInIncomplete)).toBeTruthy();
    expect(screen.queryByText(AUTH.accountSuspended)).toBeNull();
  });

  it('says the account is suspended when the session was refused for that', () => {
    searchParams = new URLSearchParams({ error: 'ACCOUNT_SUSPENDED' });
    renderWithIntl(<SignInCard oauthApp={null} />);

    expect(screen.getByText(AUTH.accountSuspended)).toBeTruthy();
    expect(screen.queryByText(AUTH.googleSignInIncomplete)).toBeNull();
  });

  it('says nothing when there was no failure', () => {
    renderWithIntl(<SignInCard oauthApp={null} />);

    expect(screen.queryByText(AUTH.googleSignInIncomplete)).toBeNull();
    expect(screen.queryByText(AUTH.accountSuspended)).toBeNull();
  });
});

describe('/sign-up — where a failed Google sign-up comes back to (MOTIR-12629)', () => {
  it('asks Better-Auth to return a failure to /sign-up with the same next', () => {
    searchParams = new URLSearchParams({ next: '/onboarding', error: 'access_denied' });
    renderWithIntl(<SignUpCard legal={null} />);

    pressGoogle();

    expect(social.mock.calls[0]![0]).toMatchObject({
      provider: 'google',
      errorCallbackURL: '/sign-up?next=%2Fonboarding',
    });
  });

  it('says "did not finish" when Google was cancelled', () => {
    searchParams = new URLSearchParams({ error: 'access_denied' });
    renderWithIntl(<SignUpCard legal={null} />);

    expect(screen.getByText(AUTH.googleSignUpIncomplete)).toBeTruthy();
  });

  it('says the account is suspended when the session was refused for that', () => {
    searchParams = new URLSearchParams({ error: 'ACCOUNT_SUSPENDED' });
    renderWithIntl(<SignUpCard legal={null} />);

    expect(screen.getByText(AUTH.accountSuspended)).toBeTruthy();
    expect(screen.queryByText(AUTH.googleSignUpIncomplete)).toBeNull();
  });
});
