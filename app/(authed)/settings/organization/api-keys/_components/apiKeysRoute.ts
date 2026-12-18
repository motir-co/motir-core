// The API keys page's own address and the `checkout` return marker Stripe comes
// back with (MOTIR-12940). One module so the server action that builds the return
// addresses and the client island that reads the marker cannot disagree. The marker
// is the same `?checkout=success|cancel` Billing & plans' own island reads.

/** This page's path — a server-action module may export nothing but functions. */
export const API_KEYS_PAGE_PATH = '/settings/organization/api-keys';

/** The query parameter Stripe's return addresses carry. */
export const CHECKOUT_MARKER = 'checkout';

/** The query parameter that holds how many purchases the list reads ("Load more"). */
export const PURCHASES_PARAM = 'purchases';
/** Purchases read on first paint, and added by each "Load more". */
export const PURCHASES_PAGE_SIZE = 20;
/** The most the list ever asks for in one read. */
export const PURCHASES_MAX = 100;

/** The row count the `purchases` query value asks for, clamped to what a read serves. */
export function purchasesLimitFrom(value: string | string[] | undefined): number {
  const n = Number(Array.isArray(value) ? value[0] : value);
  if (!Number.isInteger(n) || n < PURCHASES_PAGE_SIZE) return PURCHASES_PAGE_SIZE;
  return Math.min(n, PURCHASES_MAX);
}
