import { afterEach, describe, expect, it } from 'vitest';
import { dateOf, dayOf } from '@/lib/releases/releaseDay';

const TZ = process.env.TZ;
afterEach(() => {
  process.env.TZ = TZ;
});

describe('a release day', () => {
  it.each(['2027-03-01', '2028-02-29', '0001-01-01', '9999-12-31'])('%s comes back', (day) => {
    for (const zone of ['UTC', 'Pacific/Kiritimati', 'America/Los_Angeles']) {
      process.env.TZ = zone;
      expect(dayOf(dateOf(day)!)).toBe(day);
    }
  });

  it.each([
    '',
    '2027-02-30',
    '2027-13-01',
    '2027-00-10',
    '0000-01-01',
    '2027-3-1',
    '01-03-2027',
    '2027-03-01T00:00:00Z',
    ' 2027-03-01',
    '2027-03-01\n',
    'soon',
  ])('%j is no day', (value) => {
    expect(dateOf(value)).toBeNull();
  });
});
