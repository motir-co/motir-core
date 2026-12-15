// THE CI SPOT SETTING's instance types (MOTIR-11725).
//
// A CI runner on an AWS pool account is one machine class: 2 vCPU / 8 GiB, x86
// (`AWS_DEFAULT_INSTANCE_TYPE = 'm6i.large'` in
// `packages/orchestrator/src/adapters/aws/index.ts`). A Spot launch may walk an
// ORDERED list of instance types so that one type with no spare Spot capacity
// falls through to the next — and every type on it must be that same class, or a
// job would run on a machine the runner was never sized for.
//
// Every entry below was checked against the EC2 general purpose instance
// specifications, https://docs.aws.amazon.com/ec2/latest/instancetypes/gp.html
// (read 2026-11-18 for the first six; all fourteen re-read 2026-12-15 for
// MOTIR-12868): each is 2 vCPU, 8 GiB, x86_64.
//
// MOTIR-12868 widened the list from six to fourteen. A Spot runner now launches
// through ONE price-capacity-optimized EC2 Fleet over every type on its list ×
// every shard zone, so each type added is more Spot pools for EC2 to choose the
// deepest of. The `.large` sizes the page lists at 2 vCPU / 8 GiB x86_64 that are
// NOT on this list, and why:
//
//   - `t2.large`, `t3.large`, `t3a.large` — burstable: a CI job runs its CPU flat
//     out and would spend its credits and drop to the baseline (or bill surplus
//     credits), so it is not the machine the runner was sized for.
//   - `m5zn.large` — the high-frequency variant, priced well above the class;
//     with no MaxPrice its Spot ceiling is that higher On-Demand price.
//   - the eighth generation (`m8i`, `m8i-flex`, `m8a`, `m8azn`, `m8id`, `m8in`,
//     `m8idn`, `m8ine`, `m8ib`, `m8idb` `.large`) — not added by MOTIR-12868,
//     whose set is the fourteen below; adding one is a one-line change here,
//     checked against the same page.

/**
 * The CLOSED allowlist a write of the setting is validated against. A type not on
 * it is refused (`InvalidCiSpotInstanceTypesError`, rule `not_allowed`). Adding a
 * type is a code change, on purpose: it widens what a launch may run on.
 */
export const CI_SPOT_ALLOWED_INSTANCE_TYPES = [
  'm5.large', // 2 vCPU · 8 GiB · Intel
  'm5a.large', // 2 vCPU · 8 GiB · AMD
  'm5d.large', // 2 vCPU · 8 GiB · Intel, local NVMe
  'm5n.large', // 2 vCPU · 8 GiB · Intel, more network
  'm5dn.large', // 2 vCPU · 8 GiB · Intel, local NVMe, more network
  'm5ad.large', // 2 vCPU · 8 GiB · AMD, local NVMe
  'm6i.large', // 2 vCPU · 8 GiB · Intel
  'm6a.large', // 2 vCPU · 8 GiB · AMD
  'm6id.large', // 2 vCPU · 8 GiB · Intel, local NVMe
  'm6in.large', // 2 vCPU · 8 GiB · Intel, more network
  'm6idn.large', // 2 vCPU · 8 GiB · Intel, local NVMe, more network
  'm7i.large', // 2 vCPU · 8 GiB · Intel
  'm7i-flex.large', // 2 vCPU · 8 GiB · Intel
  'm7a.large', // 2 vCPU · 8 GiB · AMD
] as const;

/** One allowed CI Spot instance type. */
export type CiSpotInstanceType = (typeof CI_SPOT_ALLOWED_INSTANCE_TYPES)[number];

/**
 * The list a CI runner launches on when nobody has saved the setting: the whole
 * allowlist. The fleet launch (MOTIR-12868) offers every type at once and EC2
 * picks the pool, so the ORDER matters only to the permission-fallback walk —
 * the per-type RunInstances walk a role without the fleet's grants still runs:
 * today's on-demand type first, then the newer Intel generation, the older Intel
 * and the AMD equivalent (the four defaults before MOTIR-12868), then the rest.
 */
export const CI_SPOT_DEFAULT_INSTANCE_TYPES: readonly CiSpotInstanceType[] = [
  'm6i.large',
  'm7i.large',
  'm5.large',
  'm6a.large',
  'm7a.large',
  'm5a.large',
  'm7i-flex.large',
  'm6id.large',
  'm6in.large',
  'm6idn.large',
  'm5d.large',
  'm5n.large',
  'm5dn.large',
  'm5ad.large',
];

/** True when `value` is one of the allowed types. */
export function isCiSpotInstanceType(value: string): value is CiSpotInstanceType {
  return (CI_SPOT_ALLOWED_INSTANCE_TYPES as readonly string[]).includes(value);
}
