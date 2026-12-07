import { describe, expect, it } from 'vitest';
import { ACCOUNT_SUSPENDED_CODE, isAccountSuspendedError } from '@/lib/auth/accountSuspendedCode';

// MOTIR-12630 — the one predicate every sign-in surface asks.
describe('isAccountSuspendedError', () => {
  it('is the code the suspension guard throws', () => {
    expect(ACCOUNT_SUSPENDED_CODE).toBe('ACCOUNT_SUSPENDED');
  });

  it('recognises a client error carrying the code', () => {
    expect(isAccountSuspendedError({ code: 'ACCOUNT_SUSPENDED', status: 403 })).toBe(true);
  });

  it.each([
    ['another code', { code: 'INVALID_CODE' }],
    ['a non-string code', { code: 403 }],
    ['an error with no code', { message: 'network', status: 500 }],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'ACCOUNT_SUSPENDED'],
  ])('is false for %s', (_label, error) => {
    expect(isAccountSuspendedError(error)).toBe(false);
  });
});
