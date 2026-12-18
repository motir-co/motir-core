'use server';

import { selfServeApiService } from '@/lib/services/selfServeApiService';
import {
  SelfServeApiInvalidInputError,
  SelfServeApiUnavailableError,
} from '@/lib/selfServeApi/errors';
import { commonRefusalOf, logFault, settleOrg } from './settleOrg';
import {
  selfServeUsageWindow,
  type UsageRange,
  type UsageRangeRefusal,
} from './_components/usageWindow';

// The usage view's one read (MOTIR-12942 · Story MOTIR-12472). It takes the two dates
// only — never an organization id — checks the range AGAIN (the browser's values are
// never trusted, and a refused range sends no read), settles the org and the person
// from the session, calls ONE method of the shared service for that org and window,
// and answers one of six outcomes a client can tell apart:
//
//   figures       rows (and the service's own totals) for the window
//   empty         spend was readable and the window holds none
//   unavailable   spend could not be read — NEVER the same answer as `empty`
//   error         a read failed; retrying may help
//   range_refused the dates broke a rule; no read was made
//   refused       the caller may not see usage; no figures
//
// The figures are the service's, passed on in micro-dollars: no window arithmetic,
// no key join and no total of its own happens here.

const LOG = '[settings/organization/api-keys/usage]';

export interface SelfServeUsageRowDTO {
  costMicroUsd: number;
  calls: number;
}

export interface SelfServeUsageKeyRowDTO extends SelfServeUsageRowDTO {
  /** The gateway's key id, as the service reports it. */
  keyId: string;
  /** `null` when the organization's list no longer holds the key. */
  name: string | null;
  prefix: string | null;
}

export interface SelfServeUsageModelRowDTO extends SelfServeUsageRowDTO {
  model: string;
}

export type SelfServeUsageViewResult =
  | {
      status: 'figures';
      totals: SelfServeUsageRowDTO;
      keys: SelfServeUsageKeyRowDTO[];
      models: SelfServeUsageModelRowDTO[];
    }
  | { status: 'empty' }
  | { status: 'unavailable' }
  | { status: 'error' }
  | { status: 'range_refused'; reason: UsageRangeRefusal }
  | { status: 'refused'; reason: 'forbidden' | 'suspended' | 'unavailable' };

export async function loadSelfServeUsage(range: UsageRange): Promise<SelfServeUsageViewResult> {
  const window = selfServeUsageWindow(range, new Date());
  if (!window.ok) return { status: 'range_refused', reason: window.reason };

  const settled = await settleOrg();
  if (!settled.ok) return { status: 'refused', reason: settled.reason };

  try {
    const usage = await selfServeApiService.getUsage({
      organizationId: settled.organizationId,
      actorUserId: settled.actorUserId,
      from: window.from,
      to: window.to,
      bucket: 'day',
    });
    if (usage.keys.length === 0 && usage.models.length === 0) return { status: 'empty' };
    return {
      status: 'figures',
      totals: { costMicroUsd: usage.totals.costMicroUsd, calls: usage.totals.calls },
      keys: usage.keys.map((k) => ({
        keyId: k.selfServeKeyId,
        name: k.name,
        prefix: k.prefix,
        costMicroUsd: k.costMicroUsd,
        calls: k.calls,
      })),
      models: usage.models.map((m) => ({
        model: m.model,
        costMicroUsd: m.costMicroUsd,
        calls: m.calls,
      })),
    };
  } catch (err) {
    if (err instanceof SelfServeApiInvalidInputError) {
      // The window was checked above; the service's own check refusing it is a fault.
      logFault(LOG, 'usage', err);
      return { status: 'error' };
    }
    // Spend that cannot be READ because this deployment lacks its motir-ai (or gateway)
    // configuration is the not-available state — never an empty window, never $0.00.
    if (err instanceof SelfServeApiUnavailableError && err.kind === 'not_configured') {
      return { status: 'unavailable' };
    }
    const common = commonRefusalOf(err);
    if (common === 'not_available') return { status: 'unavailable' };
    if (common === 'forbidden' || common === 'suspended') {
      return { status: 'refused', reason: common };
    }
    if (common === null) logFault(LOG, 'usage', err);
    return { status: 'error' };
  }
}
