import { NextResponse } from 'next/server';
import { GatewayAccessError, gatewayAccessResponse } from '@/lib/gatewaySite/errors';
import { gatewaySiteClientConfig } from '@/lib/oauth/gatewaySiteClient';
import { OrganizationNotFoundError, OrganizationSuspendedError } from '@/lib/organizations/errors';
import {
  SelfServeApiForbiddenError,
  SelfServeApiInvalidInputError,
  SelfServeApiPurchaseRefusedError,
  SelfServeApiUnavailableError,
} from '@/lib/selfServeApi/errors';
import { SELF_SERVE_MIN_PURCHASE_CENTS } from '@/lib/selfServeApi/fee';

// The shared pieces of the four balance routes under `/api/gateway/orgs/[orgId]`
// (Story MOTIR-12634 · Subtask MOTIR-12986): the answer helpers, the ONE mapping
// from every failure a route can meet to a refusal, the two Stripe return
// addresses (built here, from the server's own configuration — never accepted
// from a caller), and the reading of the two request inputs a route takes.
//
// The routes carry no rule of their own. The fee is `selfServePurchaseFee`'s, the
// access rule is `requireGatewayOrg`'s, and what is refused is the service's.

/** The refusals this domain adds to the door's own five (`GatewayAccessCode`). */
export type BalanceRefusalCode =
  | 'below_minimum'
  | 'above_maximum'
  | 'org_closing'
  | 'invalid_input'
  | 'api_balance_unavailable';

/** A JSON answer that is never cached — every answer of the balance routes. */
export function noStoreJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** A refusal in the door's one shape: a status and `{ code }`, plus `minimumCents` on `below_minimum`. */
export function balanceRefusal(
  status: 400 | 409 | 503,
  code: BalanceRefusalCode,
  extra: { minimumCents?: number } = {},
): NextResponse {
  return noStoreJson({ code, ...extra }, status);
}

function purchaseRefusal(err: SelfServeApiPurchaseRefusedError): NextResponse {
  if (err.reason === 'org_closing') return balanceRefusal(409, 'org_closing');
  if (err.reason === 'below_minimum') {
    return balanceRefusal(400, 'below_minimum', {
      minimumCents: err.minimumCents ?? SELF_SERVE_MIN_PURCHASE_CENTS,
    });
  }
  return balanceRefusal(400, err.reason);
}

/**
 * The refusal for a failure a balance route met, or `null` for one it does not
 * know (the caller rethrows it, so a defect is never dressed as a refusal).
 *
 * The service repeats the access check the route already ran, so its own typed
 * errors are answered with the SAME three 403 codes the check uses: a role,
 * membership or suspension change landing between the two reads then reads as
 * the check's refusal, never a 500.
 */
export function balanceErrorResponse(err: unknown): NextResponse | null {
  if (err instanceof GatewayAccessError) return gatewayAccessResponse(err);
  if (err instanceof SelfServeApiForbiddenError) {
    return gatewayAccessResponse(new GatewayAccessError('billing_required'));
  }
  if (err instanceof OrganizationNotFoundError) {
    return gatewayAccessResponse(new GatewayAccessError('not_a_member'));
  }
  if (err instanceof OrganizationSuspendedError) {
    return gatewayAccessResponse(new GatewayAccessError('org_suspended'));
  }
  if (err instanceof SelfServeApiPurchaseRefusedError) return purchaseRefusal(err);
  if (err instanceof SelfServeApiInvalidInputError) return balanceRefusal(400, 'invalid_input');
  if (err instanceof SelfServeApiUnavailableError) {
    return balanceRefusal(503, 'api_balance_unavailable');
  }
  return null;
}

/** Answer a failure as its refusal, or rethrow it when it is not one. */
export function refuseOrThrow(err: unknown): NextResponse {
  const response = balanceErrorResponse(err);
  if (response === null) throw err;
  return response;
}

/**
 * Both Stripe return addresses, built from the gateway site's origin and the org
 * the access check settled: `<origin>/balance?org=<orgId>&purchase=paid` and
 * `…&purchase=cancelled`. Nothing in the request is read for either, so no
 * caller can point a Checkout at an address of their own.
 *
 * `null` when the gateway site is not configured. The access check reads the
 * same configuration on every call and refuses first, so this is only the guard
 * that keeps a null origin from becoming a thrown error.
 */
export function gatewayReturnAddresses(
  organizationId: string,
): { successUrl: string; cancelUrl: string } | null {
  const config = gatewaySiteClientConfig();
  if (!config) return null;
  const org = encodeURIComponent(organizationId);
  const base = `${config.origin}/balance?org=${org}&purchase=`;
  return { successUrl: `${base}paid`, cancelUrl: `${base}cancelled` };
}

/**
 * The quote's `amountCents` query value as a number: `null` for a missing,
 * blank or non-numeric one. A numeric value is NOT validated here — whether it
 * is a whole number of cents, and whether it is buyable, is the fee preview's.
 */
export function readQuoteAmount(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const amount = Number(raw);
  return Number.isFinite(amount) ? amount : null;
}

/** The purchase's `amountCents` from a parsed JSON body: `null` unless a whole number. */
export function readPurchaseAmount(body: unknown): number | null {
  if (typeof body !== 'object' || body === null) return null;
  const amount = (body as { amountCents?: unknown }).amountCents;
  return typeof amount === 'number' && Number.isSafeInteger(amount) ? amount : null;
}

/** The `Idempotency-Key` header, trimmed: `null` when missing or blank. */
export function readIdempotencyKey(req: Request): string | null {
  const key = req.headers.get('idempotency-key')?.trim();
  return key ? key : null;
}

/** The request's JSON body, or `undefined` when it is not valid JSON. */
export async function readJsonBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}
