import { HEADROOM_ALERT_FRACTION, SHARD_VCPU_QUOTA_TARGET } from '@/lib/ciFleet/shardTargets';
import type { GrowthKindNotAwsError } from '@/lib/ciFleet/errors';
import type { FleetGrowthOutcomeDTO } from '@/lib/dto/fleetPools';

// THE POOL-GROWTH POLICY (Story MOTIR-9362 · MOTIR-9461) — when one fleet kind's
// pool grows, and what one growth pass answers. The decision and the run are
// `fleetPoolGrowthService`; this file is the arithmetic and the vocabulary.

/** The trigger in tenths: 70% is `inUse * 10 >= granted * 7`. Derived from the
 *  headroom reading's own fraction, so the two can never disagree. */
const TRIGGER_TENTHS = Math.round(HEADROOM_ALERT_FRACTION * 10);

/**
 * Does an account using `inUse` vCPU of a live granted `granted` trigger a
 * growth? On integers, so exactly 70% triggers and 69% does not, with no float
 * rounding either way. `inUse` is rounded UP first: a fractional reading never
 * slips under the line.
 */
export function crossesGrowthThreshold(inUse: number, granted: number): boolean {
  return Math.ceil(inUse) * 10 >= granted * TRIGGER_TENTHS;
}

/**
 * The next step of a raise (MOTIR-12967): the account's granted quota x 1.5,
 * rounded up, never above the 2,500 target. Computed from what AWS actually
 * granted, so a partial grant is a valid step. On integers: no float rounding.
 */
export function nextQuotaStepVcpu(granted: number): number {
  return Math.min(SHARD_VCPU_QUOTA_TARGET, Math.ceil((granted * 3) / 2));
}

/**
 * How long a growth CLAIM — the event row a pass writes before its AWS call —
 * holds the kind. A claim younger than this keeps a second pass out; an older
 * one is taken as abandoned (the pass that wrote it crashed), so a crash cannot
 * block a kind for ever. The unattended add-shard resumes by the account's
 * derived name, so the pass after a crash finishes it rather than duplicating.
 */
export const GROWTH_CLAIM_STALE_MS = 15 * 60_000;

/** A refused growth backs off before the next attempt (MOTIR-9462): 30 minutes,
 *  doubling per consecutive refusal, capped at 6 hours. */
export const REFUSAL_BACKOFF_BASE_MS = 30 * 60_000;
export const REFUSAL_BACKOFF_CAP_MS = 6 * 60 * 60_000;

/** An open quota raise older than this is alerted on, once (MOTIR-9462). */
export const SLOW_QUOTA_REQUEST_AGE_MS = 24 * 60 * 60_000;

/** How long to wait after the newest of `consecutiveRefusals` refused growths —
 *  0 with none. Derived from the stored events, so a restart loses nothing. */
export function refusalBackoffMs(consecutiveRefusals: number): number {
  if (consecutiveRefusals <= 0) return 0;
  const doublings = Math.min(consecutiveRefusals - 1, 16);
  return Math.min(REFUSAL_BACKOFF_BASE_MS * 2 ** doublings, REFUSAL_BACKOFF_CAP_MS);
}

/** An account the decision could not compare, and why — reported, never
 *  compared against a stored or default quota. */
export interface GrowthSkip {
  shardId: string;
  reason: string;
}

/** The figures a growth was decided on. */
export interface GrowthTrigger {
  triggeringShardId: string;
  vcpuInUse: number;
  grantedQuota: number;
}

/** One quota raise a growth step filed: which account, which quota, from what
 *  value to what value. Holds no credential. */
export interface QuotaStepRaise {
  shardId: string;
  shardName: string;
  quotaCode: string;
  from: number | null;
  to: number;
  awsRequestId: string;
  quotaRequestId: string;
}

/** What one `growKind` call did. Carries ids and figures only, never a
 *  credential. */
export type GrowthResult =
  | { result: 'not_aws'; fleetKind: string; error: GrowthKindNotAwsError }
  | { result: 'below_threshold'; fleetKind: string; skipped: GrowthSkip[] }
  | {
      result: 'in_flight';
      fleetKind: string;
      /** The unfinished growth holding the kind; null when another pass holds
       *  the kind's lock at this instant. */
      eventId: string | null;
      skipped: GrowthSkip[];
    }
  | (GrowthTrigger & {
      /** A shared account below the target was raised a step (MOTIR-12967),
       *  with the ready spare promoted beside it when there was one. */
      result: 'raised';
      fleetKind: string;
      outcome: Extract<FleetGrowthOutcomeDTO, 'spare_promoted' | 'waiting_for_quota'>;
      eventId: string;
      promotedSpareId: string | null;
      raises: QuotaStepRaise[];
      skipped: GrowthSkip[];
    })
  | (GrowthTrigger & {
      /** The trigger fired and the raise step filed nothing — one is open on the
       *  account, AWS closed the last one with no increase, or the pool cannot be
       *  read — and only a ready spare was promoted, if there was one. Never a new
       *  account: one is created only when every shared account holds the target. */
      result: 'held';
      fleetKind: string;
      why: 'raise_open' | 'no_increase' | 'unreadable_account';
      /** The account the step was meant for, when there is one. */
      targetShardId: string | null;
      promotedSpareId: string | null;
      eventId: string | null;
      skipped: GrowthSkip[];
    })
  | (GrowthTrigger & {
      result: 'grown';
      fleetKind: string;
      outcome: Exclude<FleetGrowthOutcomeDTO, 'refused'>;
      eventId: string;
      promotedSpareId: string | null;
      newShardId: string;
      quotaRequestId: string | null;
      skipped: GrowthSkip[];
    })
  | (GrowthTrigger & {
      result: 'refused';
      fleetKind: string;
      /** AWS's reason, or the refusal's own text — never a credential. */
      reason: string;
      /** A spare promoted before the create was refused: the promotion stands. */
      promotedSpareId: string | null;
      skipped: GrowthSkip[];
    });

/** What one `settleGrantedSpares` call did. */
export interface SettleSparesResult {
  fleetKind: string;
  /** The kind's lock was held by another pass; nothing was read. */
  locked: boolean;
  /** Spares a waiting growth created, now in the shared pool. */
  joined: Array<{ shardId: string; eventId: string }>;
  /** Replacement spares whose raise was granted, now the kind's ready spare. */
  readied: string[];
}
