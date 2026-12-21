import { NextResponse } from 'next/server';
import { noStoreJson } from '@/lib/gatewaySite/balanceRoutes';
import { GatewayAccessError, gatewayAccessResponse } from '@/lib/gatewaySite/errors';
import { OrganizationNotFoundError, OrganizationSuspendedError } from '@/lib/organizations/errors';
import {
  SelfServeApiForbiddenError,
  SelfServeApiInvalidInputError,
  SelfServeApiKeyNotInOrgError,
  SelfServeApiKeyRefusedError,
  SelfServeApiUnavailableError,
} from '@/lib/selfServeApi/errors';

// The shared pieces of the self-serve KEY and USAGE routes under
// `/api/gateway/orgs/[orgId]` (Story MOTIR-12635 · Subtask MOTIR-13043): the one
// mapping from every failure those routes can meet to a refusal. The routes carry
// no rule of their own; what is refused is the service's and the access check's.

export { noStoreJson };

/** Which route family a failure came from: the words of two of its refusals differ. */
export type SelfServeRouteFamily = 'keys' | 'usage';

/** The refusals this family adds to the door's own five (`GatewayAccessCode`). */
export type SelfServeRefusalCode =
  | 'invalid_key_request'
  | 'invalid_window'
  | 'key_not_found'
  | 'selfserve_key_cap_reached'
  | 'api_keys_unavailable'
  | 'api_usage_unavailable';

/** The gateway's own refusal code for a mint past the per-org cap. */
const CAP_REACHED_CODE = 'selfserve_key_cap_reached';

/** The names the mint form's per-field reasons are keyed by. */
const MINT_FIELDS = new Set(['name', 'expiresAt', 'quotaUsd', 'models', 'request']);

/** A refusal in the door's one shape: a status and `{ code }`, plus stated members. */
export function selfServeRefusal(
  status: 400 | 404 | 409 | 503,
  code: SelfServeRefusalCode,
  extra: { field?: string; reason?: { code: string; message: string } } = {},
): NextResponse {
  return noStoreJson({ code, ...extra }, status);
}

/**
 * The refusal for a failure a key or usage route met, or `null` for one it does
 * not know (the caller rethrows it, so a defect is never dressed as a refusal).
 *
 * The service repeats the access check the route already ran, so its own typed
 * errors answer with the SAME three 403 codes the check uses.
 */
export function selfServeErrorResponse(
  err: unknown,
  family: SelfServeRouteFamily,
): NextResponse | null {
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
  if (err instanceof SelfServeApiInvalidInputError) {
    if (family === 'usage') return selfServeRefusal(400, 'invalid_window');
    const field = MINT_FIELDS.has(err.field) ? err.field : 'request';
    return selfServeRefusal(400, 'invalid_key_request', { field });
  }
  if (err instanceof SelfServeApiKeyNotInOrgError) return selfServeRefusal(404, 'key_not_found');
  if (err instanceof SelfServeApiKeyRefusedError) {
    if (err.gatewayCode === CAP_REACHED_CODE) {
      return selfServeRefusal(409, CAP_REACHED_CODE, {
        reason: { code: err.gatewayCode, message: err.gatewayMessage },
      });
    }
    return selfServeRefusal(503, 'api_keys_unavailable');
  }
  if (err instanceof SelfServeApiUnavailableError) {
    return selfServeRefusal(
      503,
      family === 'keys' ? 'api_keys_unavailable' : 'api_usage_unavailable',
    );
  }
  return null;
}

/** Answer a failure as its refusal, or rethrow it when it is not one. */
export function refuseSelfServe(err: unknown, family: SelfServeRouteFamily): NextResponse {
  const response = selfServeErrorResponse(err, family);
  if (response === null) throw err;
  return response;
}

/** What the mint route reads from its body: the four wire fields, parsed or refused by field. */
export type MintBody =
  | {
      ok: true;
      name: string;
      expiresAt?: Date | null;
      quotaUsd?: number | null;
      models?: string[] | null;
    }
  | { ok: false; field: 'name' | 'expiresAt' | 'quotaUsd' | 'models' | 'request' };

/**
 * The mint body's four fields. Only the SHAPES the route must parse are checked
 * (a string name, an ISO date, a positive whole micro-dollar quota, an array of
 * strings); the rest — a blank or long name, a past expiry, a bad model id — is
 * the service's refusal. Any other member of the body is ignored.
 */
export function readMintBody(body: unknown): MintBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, field: 'request' };
  }
  const { name, expiresAt, quotaMicroUsd, models } = body as Record<string, unknown>;
  if (typeof name !== 'string') return { ok: false, field: 'name' };
  const out: Extract<MintBody, { ok: true }> = { ok: true, name };
  if (expiresAt !== undefined && expiresAt !== null) {
    const date = typeof expiresAt === 'string' ? new Date(expiresAt) : null;
    if (date === null || Number.isNaN(date.getTime())) return { ok: false, field: 'expiresAt' };
    out.expiresAt = date;
  }
  if (quotaMicroUsd !== undefined && quotaMicroUsd !== null) {
    if (
      typeof quotaMicroUsd !== 'number' ||
      !Number.isSafeInteger(quotaMicroUsd) ||
      quotaMicroUsd <= 0
    ) {
      return { ok: false, field: 'quotaUsd' };
    }
    out.quotaUsd = quotaMicroUsd / 1_000_000;
  }
  if (models !== undefined && models !== null) {
    if (!Array.isArray(models) || models.some((m) => typeof m !== 'string')) {
      return { ok: false, field: 'models' };
    }
    out.models = models.length === 0 ? null : (models as string[]);
  }
  return out;
}
