import { describe, expect, it } from 'vitest';

import { editDistance } from '@/lib/utils/editDistance';

describe('editDistance', () => {
  it.each([
    ['', '', 0],
    ['same', 'same', 0],
    ['', 'abc', 3],
    ['abc', '', 3],
    ['abc', 'abx', 1],
    ['abc', 'abbc', 1],
    ['01ad06', '01ad01ad06', 4],
    ['kitten', 'sitting', 3],
  ])('%j → %j is %i', (a, b, distance) => {
    expect(editDistance(a, b)).toBe(distance);
    expect(editDistance(b, a)).toBe(distance);
  });
});
