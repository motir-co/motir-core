'use server';

import { getSession } from '@/lib/auth';
import { isCloudBilling } from '@/lib/billing/availability';
import { resolveBaseUrlTrimmed } from '@/lib/baseUrl';
import { orgCan } from '@/lib/organizations/capabilities';
import { OrganizationNotFoundError, OrganizationSuspendedError } from '@/lib/organizations/errors';
import { selfServeApiService } from '@/lib/services/selfServeApiService';
import {
  SelfServeApiForbiddenError,
  SelfServeApiPurchaseRefusedError,
} from '@/lib/selfServeApi/errors';
import { resolveActiveOrganizationForPane } from '@/lib/workspaces/tierDisclosure.server';
import { API_KEYS_PAGE_PATH, CHECKOUT_MARKER } from './_components/apiKeysRoute';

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

/** The org and the actor, settled from the session — or why there is none. */
async function settle(): Promise<
  | { ok: true; organizationId: string; actorUserId: string }
  | { ok: false; reason: ApiBalanceRefusal }
> {
  if (!isCloudBilling()) return { ok: false, reason: 'unavailable' };
  const session = await getSession();
  if (!session) return { ok: false, reason: 'forbidden' };
  const current = await resolveActiveOrganizationForPane(session.user.id);
  if (!current || !orgCan(current.role, 'manageBilling')) return { ok: false, reason: 'forbidden' };
  return { ok: true, organizationId: current.organization.id, actorUserId: session.user.id };
}

function refusalOf(err: unknown, action: string): ApiBalanceRefusal {
  if (err instanceof SelfServeApiPurchaseRefusedError) return err.reason;
  if (err instanceof OrganizationSuspendedError) return 'suspended';
  if (err instanceof SelfServeApiForbiddenError || err instanceof OrganizationNotFoundError) {
    return 'forbidden';
  }
  console.error(`${LOG} ${action} failed`, {
    error: err instanceof Error ? err.name : 'UnknownError',
  });
  return 'unavailable';
}

/**
 * The amount, fee and total for buying `amountCents` of API balance — the shared
 * service's fee rule, so the browser never carries a copy of it.
 */
export async function previewApiBalancePurchase(
  amountCents: number,
): Promise<PreviewApiBalancePurchaseResult> {
  const settled = await settle();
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
  const settled = await settle();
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
