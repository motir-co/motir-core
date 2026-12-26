// The one place gateway quota becomes credits (Story MOTIR-13134 · MOTIR-13451).
//
// The gateway counts an app key's spend in its own quota units; a member reads credits. An
// app's organisation is charged call by call, each call rounded on its own, so a figure
// converted here in one step is a close estimate of the ledger and never the ledger itself.

/** Gateway quota units to one US dollar. */
export const GATEWAY_QUOTA_UNITS_PER_USD = 500_000;

/** Micro-dollars of model cost to one credit, before the lane's multiplier. */
export const MICRO_USD_PER_CREDIT = 435;

/**
 * The `app` lane's rate in motir-ai: model cost plus 20%. motir-core holds no copy of that
 * table, so this constant changes when the lane's rate there does.
 */
export const APP_LANE_MULTIPLIER = 0.1566;

const MICRO_USD_PER_USD = 1_000_000;

/** Whole credits for a gateway quota figure: 1,500,000 quota units are 1,080 credits. */
export function creditsFromAppQuota(quota: number): number {
  const microUsd = (quota / GATEWAY_QUOTA_UNITS_PER_USD) * MICRO_USD_PER_USD;
  return Math.round((microUsd / MICRO_USD_PER_CREDIT) * APP_LANE_MULTIPLIER);
}
