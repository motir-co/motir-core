// MOTIR-12966 — the access value's two readers: the contract's fail-closed read
// and the write's refusing parse.
import { describe, expect, it } from 'vitest';
import { parseApplicationAccessRequest } from '@/lib/hosting/applicationAccessRequest';
import { InvalidApplicationAccessError } from '@/lib/hosting/errors';
import {
  applicationAccessOf,
  parseApplicationAccess,
} from '@/lib/publicAddresses/applicationAccess';

describe('applicationAccessOf', () => {
  it('opens only on an explicit public and fails closed on anything else', () => {
    expect(applicationAccessOf('public')).toBe('public');
    for (const stored of [null, undefined, 'members_only', 'PUBLIC', '', 42, {}]) {
      expect(applicationAccessOf(stored)).toBe('members_only');
    }
  });
});

describe('parseApplicationAccess', () => {
  it('knows the two values and returns null for the rest, never defaulting', () => {
    expect(parseApplicationAccess('public')).toBe('public');
    expect(parseApplicationAccess('members_only')).toBe('members_only');
    for (const v of [null, undefined, 'Public', 'private', 1]) {
      expect(parseApplicationAccess(v)).toBeNull();
    }
  });
});

describe('parseApplicationAccessRequest', () => {
  it('takes { access } and refuses everything else, naming the field', () => {
    expect(parseApplicationAccessRequest({ access: 'public' })).toBe('public');
    expect(() => parseApplicationAccessRequest(null)).toThrow(InvalidApplicationAccessError);
    expect(() => parseApplicationAccessRequest([])).toThrow(InvalidApplicationAccessError);
    expect(() => parseApplicationAccessRequest({ access: 'x' })).toThrow(
      expect.objectContaining({ field: 'access' }),
    );
  });
});
