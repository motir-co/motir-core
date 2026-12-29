import { describe, expect, it } from 'vitest';
import { ReviewVerdictLateError } from '@/lib/agentReview/errors';
import { describeVersionDifference } from '@/lib/agentReview/versionDifference';

// WHY A VERDICT IS LATE (Bug MOTIR-13713) — read from the two versions, so a set that was
// only listed differently is never reported as a push.

const A = 'acme/web#1@aaa';
const B = 'acme/web#2@bbb';
const C = 'acme/api#3@ccc';

describe('describeVersionDifference', () => {
  it.each([
    [
      'another head',
      'acme/web#1@old',
      A,
      'names a head that is not the current one for acme/web#1',
    ],
    [
      'an extra pull request',
      `${A},${B}`,
      A,
      'lists acme/web#2, which the current version does not',
    ],
    ['missing pull requests', A, `${C},${A},${B}`, 'leaves out acme/api#3, acme/web#2'],
    [
      'all three at once',
      `acme/web#1@old,${B}`,
      `${C},${A}`,
      'names a head that is not the current one for acme/web#1; it lists acme/web#2, which the current version does not; it leaves out acme/api#3',
    ],
    [
      'the same set spelled another way',
      ` ${B}, ${A},`,
      `${A},${B}`,
      'names the same pull requests at the same heads, but is not written the same way',
    ],
    [
      'a member with no head',
      'acme/web#1',
      A,
      'names a head that is not the current one for acme/web#1',
    ],
  ])('%s', (_label, submitted, current, expected) => {
    expect(describeVersionDifference(submitted, current)).toBe(expected);
  });
});

describe('ReviewVerdictLateError', () => {
  it('names the current version and keeps it as a field', () => {
    const err = new ReviewVerdictLateError(`${A},${B}`, A);
    expect(err.currentVersion).toBe(A);
    expect(err.message).toContain(`The card’s current version is ${A} —`);
    expect(err.message).not.toMatch(/push|head/);
  });

  it('names no version when none was read', () => {
    const err = new ReviewVerdictLateError(A, null);
    expect(err.currentVersion).toBeNull();
    expect(err.message).toContain('Read the card again');
  });
});
