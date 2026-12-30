import type { GatewayAppKeySpend } from '@/lib/gateway/appKeyClient';

// An app's own build budget against what the app has spent, in gateway quota units (Story
// MOTIR-13134 · MOTIR-13451). The app page's credit block and a running build's check-in
// (MOTIR-13748) both decide "near the limit" here, so the two can never disagree.

/** The share of its cap at which an app reads as near its limit (design notes §16.7). */
export const PROJECT_APP_NEAR_BUDGET_FRACTION = 0.8;

/**
 * The cap in quota units. An organisation with a plan gives the app none, and so does a key
 * the gateway holds with no ceiling, whatever the limits table answers now: that key spends
 * the organisation's credits, and its remainder is not a budget (the plan may have lapsed, or
 * could not be read, since the key was minted or lifted). Otherwise the cap is the budget the
 * app's own key has, because that is where the gateway stops it; before a key is minted it
 * is the limits table's number.
 */
export function capQuotaOf(
  tableBudget: number | null,
  spend: GatewayAppKeySpend | null,
): number | null {
  if (tableBudget === null || spend?.unlimitedQuota) return null;
  return spend ? spend.usedQuota + spend.remainingQuota : tableBudget;
}

/** Whether what was spent is at least the near-limit share of the cap. */
export function isNearCap(spent: number, cap: number): boolean {
  return cap <= 0 || spent / cap >= PROJECT_APP_NEAR_BUDGET_FRACTION;
}
