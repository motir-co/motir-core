// The one dollar formatter for the API keys page (MOTIR-12940), beside Billing's
// own `billingFormat.ts`. The self-serve service answers whole CENTS for a
// purchase's amount, fee and total and MICRO-DOLLARS for balance, spend and quota;
// this module turns the cents into what a person reads and holds the one
// micro-dollar → cent conversion, so no section converts on its own.

/** Micro-dollars in one cent (1 USD = 1,000,000 micro-dollars = 100 cents). */
export const MICRO_USD_PER_CENT = 10_000;

/**
 * Whole US cents → `$10.80`. Always two decimals, so 0 reads `$0.00` and 80 reads
 * `$0.80`; a locale only moves the separators and the symbol's side.
 */
export function formatUsdCents(cents: number, locale = 'en-US'): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

/**
 * Micro-dollars → whole cents, rounded DOWN: a balance is never shown as more than
 * it is (a part-cent stays unspent in the figure, never invented).
 */
export function microUsdToCents(microUsd: number): number {
  return Math.floor(microUsd / MICRO_USD_PER_CENT);
}

/**
 * What a person typed in the amount field → whole cents, or `null` when it is not
 * dollars-and-cents (empty, a letter, more than two decimals, a sign). Pure string
 * arithmetic: `10.1` is 1010 cents, never `1010.0000000000001`.
 */
export function parseUsdAmountToCents(input: string): number | null {
  const text = input.trim().replace(/^\$/, '');
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const dollars = Number(match[1]);
  const cents = Number((match[2] ?? '').padEnd(2, '0'));
  return dollars * 100 + cents;
}

/**
 * Micro-dollars → whole cents, rounded to the NEAREST cent. The keys list shows what
 * a key SPENT, where the balance shows what is LEFT: a figure that is half a cent
 * under reads as the cent it is closest to, and a key that spent something never
 * reads as a hair under it twice over.
 */
export function microUsdToNearestCents(microUsd: number): number {
  return Math.round(microUsd / MICRO_USD_PER_CENT);
}
