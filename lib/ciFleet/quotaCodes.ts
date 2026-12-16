// THE SERVICE QUOTAS CODES A FLEET ACCOUNT'S RAISE MAY NAME (MOTIR-12896) — kept
// below the repositories, mappers and services that all name them.

/** Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances, in vCPUs —
 *  the account's real cap: a Spot request EC2 refuses launches here instead. */
export const DEFAULT_FLEET_QUOTA_CODE = 'L-1216C47A';

/** All Standard (A, C, D, H, I, M, R, T, Z) Spot Instance Requests, in vCPUs. A
 *  runner's Spot launch is refused with `MaxSpotInstanceCountExceeded` against
 *  it, and a new account starts at 32 (16 two-vCPU runners). */
export const SPOT_FLEET_QUOTA_CODE = 'L-34B43A08';

/** The two quotas a raise may name — a code outside it is refused before AWS. */
export const RAISABLE_FLEET_QUOTA_CODES: readonly string[] = [
  DEFAULT_FLEET_QUOTA_CODE,
  SPOT_FLEET_QUOTA_CODE,
];
