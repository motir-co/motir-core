import { describe, expect, it } from 'vitest';
import { InvalidEstimateError } from '@/lib/estimation/errors';
import { MAX_STORY_POINTS, validateStoryPoints } from '@/lib/estimation/validate';

// The shared story-point rule (`Decimal(6, 2)`: 0 to 9999.99, at most two
// decimal places). MOTIR-13691: the precision check compared `points * 100`
// with a whole number, which refused 1.1, 0.07, 2.01 and every other value
// whose product is inexact in binary floating point.
describe('validateStoryPoints', () => {
  it('passes null through (the clear value)', () => {
    expect(validateStoryPoints(null)).toBeNull();
  });

  it.each([0, 0.07, 0.5, 1, 1.1, 1.15, 2.01, 13, MAX_STORY_POINTS])(
    'accepts %s and returns it unchanged',
    (points) => {
      expect(validateStoryPoints(points)).toBe(points);
    },
  );

  it('accepts every two-decimal value from 0 to 9999.99', () => {
    const refused: number[] = [];
    for (let hundredths = 0; hundredths <= 999_999; hundredths += 1) {
      // Dividing two exact integers gives the double the decimal literal parses to.
      const points = hundredths / 100;
      try {
        validateStoryPoints(points);
      } catch {
        refused.push(points);
      }
    }
    expect(refused).toEqual([]);
  });

  it.each([1.005, 1.234, 0.001, 9999.985])('refuses %s: more than two decimal places', (points) => {
    expect(() => validateStoryPoints(points)).toThrow(InvalidEstimateError);
    expect(() => validateStoryPoints(points)).toThrow(/at most two decimal places/);
  });

  it.each([
    [-1, /must not be negative/],
    [10_000, /must not exceed 9999\.99/],
    [Number.NaN, /finite number/],
    [Number.POSITIVE_INFINITY, /finite number/],
  ])('refuses %s', (points, message) => {
    expect(() => validateStoryPoints(points)).toThrow(InvalidEstimateError);
    expect(() => validateStoryPoints(points)).toThrow(message);
  });
});
