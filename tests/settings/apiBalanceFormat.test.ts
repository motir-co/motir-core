import { describe, expect, it } from 'vitest';
import {
  MICRO_USD_PER_CENT,
  formatUsdCents,
  microUsdToCents,
  parseUsdAmountToCents,
} from '@/app/(authed)/settings/organization/api-keys/_components/apiBalanceFormat';

// MOTIR-12940 — the API keys page's one dollar formatter, and the two conversions
// beside it (micro-dollars → cents for the balance, typed dollars → cents for the
// buy form). Pure functions: no DB, no DOM.

describe('formatUsdCents', () => {
  it.each([
    [0, '$0.00'],
    [80, '$0.80'],
    [1000, '$10.00'],
    [1080, '$10.80'],
    [10_550, '$105.50'],
    [99_999_999, '$999,999.99'],
  ])('renders %i cents as %s', (cents, text) => {
    expect(formatUsdCents(cents)).toBe(text);
  });

  it('never loses a decimal place — a value whose cents are 5 or 50 keeps both', () => {
    expect(formatUsdCents(5)).toBe('$0.05');
    expect(formatUsdCents(1050)).toBe('$10.50');
    expect(formatUsdCents(1001)).toBe('$10.01');
  });

  it('moves only the separators for another locale, never the figure', () => {
    expect(formatUsdCents(1080, 'de')).toMatch(/^10,80\s\$$/);
  });
});

describe('microUsdToCents', () => {
  it('converts at 10,000 micro-dollars to the cent', () => {
    expect(MICRO_USD_PER_CENT).toBe(10_000);
    expect(microUsdToCents(10_000_000)).toBe(1000);
    expect(microUsdToCents(800_000)).toBe(80);
    expect(microUsdToCents(0)).toBe(0);
  });

  it('rounds DOWN, so a part-cent is never shown as a whole one', () => {
    expect(microUsdToCents(19_999)).toBe(1);
    expect(microUsdToCents(9_999)).toBe(0);
  });
});

describe('parseUsdAmountToCents', () => {
  it.each([
    ['10', 1000],
    ['10.0', 1000],
    ['10.5', 1050],
    ['10.50', 1050],
    ['0.80', 80],
    ['$25', 2500],
    [' 5.00 ', 500],
    ['100.1', 10_010],
  ])('reads %j as %i cents', (text, cents) => {
    expect(parseUsdAmountToCents(text)).toBe(cents);
  });

  it.each(['', 'abc', '-5', '1.234', '1,000', '10.', '.5', '1e3', '10 000'])(
    'refuses %j',
    (text) => {
      expect(parseUsdAmountToCents(text)).toBeNull();
    },
  );
});
