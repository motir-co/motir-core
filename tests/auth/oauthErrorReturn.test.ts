import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_SUSPENDED_ERROR_CODE,
  SIGN_IN_PATH,
  SIGN_UP_PATH,
  oauthErrorCallbackURL,
  oauthErrorMessageKey,
} from '@/lib/auth/oauthErrorReturn';

// MOTIR-12629 — the pure half of sending a failed Google sign-in back to the
// page it started from.

describe('oauthErrorCallbackURL', () => {
  it('is the bare page when the page carried no query', () => {
    expect(oauthErrorCallbackURL(SIGN_IN_PATH, new URLSearchParams())).toBe('/sign-in');
  });

  it('keeps every parameter the page carried, next included', () => {
    const params = new URLSearchParams({ next: '/device?user_code=ABCD-EFGH', draft: 'd1' });
    expect(oauthErrorCallbackURL(SIGN_UP_PATH, params)).toBe(
      '/sign-up?next=%2Fdevice%3Fuser_code%3DABCD-EFGH&draft=d1',
    );
  });

  it('drops the error Better-Auth left on an earlier failure, which it appends again', () => {
    const params = new URLSearchParams({
      error: 'access_denied',
      next: '/items',
      error_description: 'denied',
    });
    expect(oauthErrorCallbackURL(SIGN_IN_PATH, params)).toBe('/sign-in?next=%2Fitems');
  });

  it('is the bare page when the only parameters were the old error', () => {
    const params = new URLSearchParams({ error: 'access_denied' });
    expect(oauthErrorCallbackURL(SIGN_IN_PATH, params)).toBe('/sign-in');
  });

  it('does not change the parameters it was given', () => {
    const params = new URLSearchParams({ error: 'x', next: '/items' });
    oauthErrorCallbackURL(SIGN_IN_PATH, params);
    expect(params.get('error')).toBe('x');
  });
});

describe('oauthErrorMessageKey', () => {
  it('is nothing when there was no error', () => {
    expect(oauthErrorMessageKey(null, 'googleSignInIncomplete')).toBeNull();
    expect(oauthErrorMessageKey('', 'googleSignInIncomplete')).toBeNull();
  });

  it('is the account-suspended message for a refused suspended account', () => {
    expect(oauthErrorMessageKey(ACCOUNT_SUSPENDED_ERROR_CODE, 'googleSignUpIncomplete')).toBe(
      'accountSuspended',
    );
  });

  it("is the page's own did-not-finish message for every other failure", () => {
    for (const code of ['access_denied', 'invalid_code', 'unable_to_create_session', 'x']) {
      expect(oauthErrorMessageKey(code, 'googleSignInIncomplete')).toBe('googleSignInIncomplete');
    }
  });
});
