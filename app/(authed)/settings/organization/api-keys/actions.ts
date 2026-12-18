'use server';

import { resolveBaseUrlTrimmed } from '@/lib/baseUrl';
import { selfServeApiService } from '@/lib/services/selfServeApiService';
import { SelfServeApiPurchaseRefusedError } from '@/lib/selfServeApi/errors';
import { API_KEYS_PAGE_PATH, CHECKOUT_MARKER } from './_components/apiKeysRoute';
import { commonRefusalOf, logFault, settleOrg } from './settleOrg';

// The API keys page's two mutation seams (MOTIR-12940 · Story MOTIR-12472). Server
// actions rather than an `/api/organizations/[orgId]/...` route so the ORGANIZATION
// NEVER TRAVELS FROM THE BROWSER: neither declares an org parameter, each settles
// it from the session with `resolveActiveOrganizationForPane` — the resolver the
// page itself used — so a person in two orgs previews and buys for the org the
// server settled for them and for no other.
//
// Transport only: every rule (the fee, the minimum, the maximum, billing rights,
// suspension, the Checkout request) is `selfServeApiService`'s. A typed refusal
// leaves as a small discriminated result the island words from the catalogue —
// NO provider string is passed through — and anything unexpected is logged here
// and answered as `unavailable`.

/** Why a preview or a purchase did not go ahead. */
export type ApiBalanceRefusal =
  | 'below_minimum'
  | 'above_maximum'
  | 'org_closing'
  | 'forbidden'
  | 'suspended'
  | 'unavailable';

export type PreviewApiBalancePurchaseResult =
  | { ok: true; amountCents: number; feeCents: number; totalCents: number }
  | { ok: false; reason: ApiBalanceRefusal };

export type StartApiBalancePurchaseResult =
  | { ok: true; url: string }
  | { ok: false; reason: ApiBalanceRefusal };

const LOG = '[settings/organization/api-keys]';

function refusalOf(err: unknown, action: string): ApiBalanceRefusal {
  if (err instanceof SelfServeApiPurchaseRefusedError) return err.reason;
  const common = commonRefusalOf(err);
  if (common === 'suspended' || common === 'forbidden') return common;
  if (common === null) logFault(LOG, action, err);
  return 'unavailable';
}

/**
 * The amount, fee and total for buying `amountCents` of API balance — the shared
 * service's fee rule, so the browser never carries a copy of it.
 */
export async function previewApiBalancePurchase(
  amountCents: number,
): Promise<PreviewApiBalancePurchaseResult> {
  const settled = await settleOrg();
  if (!settled.ok) return settled;
  try {
    const fee = selfServeApiService.previewFee(amountCents);
    return fee.ok ? fee : { ok: false, reason: fee.reason };
  } catch (err) {
    return { ok: false, reason: refusalOf(err, 'preview') };
  }
}

/**
 * Start buying `amountCents` of API balance for the org the server settled: the
 * Stripe Checkout URL, returning to THIS page's own success and cancel addresses,
 * built here where the base address is known.
 */
export async function startApiBalancePurchase(
  amountCents: number,
): Promise<StartApiBalancePurchaseResult> {
  const settled = await settleOrg();
  if (!settled.ok) return settled;
  const page = `${resolveBaseUrlTrimmed()}${API_KEYS_PAGE_PATH}`;
  try {
    const started = await selfServeApiService.startPurchase({
      organizationId: settled.organizationId,
      actorUserId: settled.actorUserId,
      amountCents,
      successUrl: `${page}?${CHECKOUT_MARKER}=success`,
      cancelUrl: `${page}?${CHECKOUT_MARKER}=cancel`,
    });
    return { ok: true, url: started.url };
  } catch (err) {
    return { ok: false, reason: refusalOf(err, 'start purchase') };
  }
}
