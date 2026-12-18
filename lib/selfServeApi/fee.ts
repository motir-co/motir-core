// THE SELF-SERVE PURCHASE FEE (MOTIR-12938) — motir-core's one statement of
// motir-ai's rule for what Motir charges on an API balance purchase
// (`src/billing/apiBalanceFee.ts` there; contract §"API balance purchase"). The
// buy form previews the fee while a person types, and the service checks an
// amount against the same limits before it opens a Checkout, so the figures a
// person sees are the figures Stripe charges.
//
// Integer arithmetic only: 5.5% of the amount rounded half-up to the cent, never
// under the 80-cent floor, in whole US cents. No imports — it is a pure function a
// client component can read too.

/** The smallest amount that can be bought: $5.00. */
export const SELF_SERVE_MIN_PURCHASE_CENTS = 500;
/** The least Motir charges as a fee on any purchase: $0.80. */
export const SELF_SERVE_MIN_FEE_CENTS = 80;
/** Stripe's one-payment ceiling, on the amount PLUS its fee: $999,999.99. */
export const SELF_SERVE_MAX_TOTAL_CENTS = 99_999_999;

export type SelfServePurchaseFeeRefusal = 'below_minimum' | 'above_maximum';

export type SelfServePurchaseFee =
  | { ok: true; amountCents: number; feeCents: number; totalCents: number }
  | { ok: false; reason: SelfServePurchaseFeeRefusal };

/**
 * The fee and total for buying `amountCents` of API balance, or the reason the
 * amount cannot be bought. An amount that is not a whole number of cents, or is
 * under $5.00, is `below_minimum`; one whose total passes Stripe's ceiling is
 * `above_maximum`.
 */
export function selfServePurchaseFee(amountCents: number): SelfServePurchaseFee {
  if (!Number.isSafeInteger(amountCents) || amountCents < SELF_SERVE_MIN_PURCHASE_CENTS) {
    return { ok: false, reason: 'below_minimum' };
  }
  const feeCents = Math.max(SELF_SERVE_MIN_FEE_CENTS, Math.floor((amountCents * 55 + 500) / 1000));
  const totalCents = amountCents + feeCents;
  if (totalCents > SELF_SERVE_MAX_TOTAL_CENTS) return { ok: false, reason: 'above_maximum' };
  return { ok: true, amountCents, feeCents, totalCents };
}
