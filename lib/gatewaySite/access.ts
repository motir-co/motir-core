import { bearerFromHeader } from '@/lib/apiTokens/routeAuth';
import type { GatewayPersonDTO } from '@/lib/dto/gatewayAccount';
import { GatewayAccessError } from '@/lib/gatewaySite/errors';
import { gatewayAccountService, type GatewayOrgAccess } from '@/lib/services/gatewayAccountService';

// The first call of every route under `/api/gateway` (Story MOTIR-12632 · Subtask
// MOTIR-12642). A route reads its own org id from its request and hands it here;
// nothing else decides who the caller is or what they may do for an org.
//
// Only the `Authorization: Bearer` header is read. A Motir browser session is
// never accepted in place of the token: the website's server calls on the
// person's behalf and carries no cookie of theirs.

/** The person behind the request's gateway token, or a `GatewayAccessError`. */
export async function requireGatewayPerson(req: Request): Promise<GatewayPersonDTO> {
  const bearer = bearerFromHeader(req.headers.get('authorization'));
  if (!bearer) throw new GatewayAccessError('unauthorized');
  return gatewayAccountService.personFromToken(bearer);
}

/**
 * The person, the org and their role — {@link requireGatewayPerson} first, then
 * `not_a_member`, `org_suspended` and (when `billing` is asked for)
 * `billing_required`, in that order, read fresh on every call.
 */
export async function requireGatewayOrg(
  req: Request,
  organizationId: string,
  options: { billing: boolean },
): Promise<GatewayOrgAccess> {
  const person = await requireGatewayPerson(req);
  return gatewayAccountService.orgAccess(person, organizationId, options.billing);
}
