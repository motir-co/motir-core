import type { OrganizationRole } from '@/generated/prisma/client';
import type { GatewayAccountDTO, GatewayPersonDTO } from '@/lib/dto/gatewayAccount';
import { GatewayAccessError } from '@/lib/gatewaySite/errors';
import { toGatewayAccountDTO, toGatewayPersonDTO } from '@/lib/mappers/gatewayAccountMappers';
import { GATEWAY_SITE_CLIENT_ID, gatewayResourceUrl } from '@/lib/oauth/config';
import { gatewaySiteClientConfig } from '@/lib/oauth/gatewaySiteClient';
import { providerTokenHash } from '@/lib/oauth/tokenHash';
import { orgCan } from '@/lib/organizations/capabilities';
import { oauthAccessTokenRepository } from '@/lib/repositories/oauthAccessTokenRepository';
import { organizationMembershipRepository } from '@/lib/repositories/organizationMembershipRepository';
import { workspacesService } from '@/lib/services/workspacesService';
import { withSystemContext, withUserContext } from '@/lib/workspaces/context';

// The gateway website's door into Motir (Story MOTIR-12632 · Subtask MOTIR-12642):
// who a gateway token belongs to, whether they may act for an org, and what the
// website is told about them. Everything is read from the database on EVERY
// call, so a suspension, a removal or a role change holds from the next call,
// not when the token runs out.
//
// ⚠️ ONE 401 FOR EVERY UNUSABLE TOKEN. Unknown, expired, revoked, issued to
// another client or for another resource, bound to a connection (an MCP token),
// or the gateway not configured at all: the caller is told `unauthorized` and
// nothing more, so the answer cannot be used to probe which tokens exist.
//
// It never reads a browser session. The MCP gate (`resolveAccessToken`) stands
// beside it unchanged: it refuses a token with no connection, which every
// gateway token is, and this refuses a token with one.

/** The org a gateway call acts for, and the person's role in it. */
export interface GatewayOrgAccess {
  person: GatewayPersonDTO;
  organization: { id: string; name: string };
  role: OrganizationRole;
}

function unauthorized(): GatewayAccessError {
  return new GatewayAccessError('unauthorized');
}

/** Exactly the one gateway resource, nothing else beside it. */
function boundToGatewayResource(resources: string[]): boolean {
  return resources.length === 1 && resources[0] === gatewayResourceUrl();
}

export const gatewayAccountService = {
  /**
   * The person a gateway access token was issued to. Refuses `unauthorized`
   * for any unusable token and `account_suspended` for a suspended person,
   * whose row is read in the same transaction as the token.
   */
  async personFromToken(bearer: string): Promise<GatewayPersonDTO> {
    if (!gatewaySiteClientConfig()) throw unauthorized();
    const tokenHash = providerTokenHash(bearer);
    const row = await withSystemContext((tx) =>
      oauthAccessTokenRepository.findWithUserByTokenHash(tokenHash, tx),
    );
    if (
      !row ||
      row.revoked ||
      row.expiresAt.getTime() <= Date.now() ||
      row.clientId !== GATEWAY_SITE_CLIENT_ID ||
      row.referenceId !== null ||
      !boundToGatewayResource(row.resources) ||
      !row.user
    ) {
      throw unauthorized();
    }
    if (row.user.suspendedAt) throw new GatewayAccessError('account_suspended');
    return toGatewayPersonDTO(row.user);
  },

  /**
   * May `person` act for `organizationId`? Refuses, in this order:
   * `not_a_member` (also for an org that does not exist — the same answer),
   * `org_suspended`, then `billing_required` when the route asks for billing
   * rights (`orgCan(role, 'manageBilling')`, Motir settings' own rule).
   *
   * ⚠️ READ UNDER `withUserContext`, which binds only the person: the
   * membership policy shows them their OWN rows and hides every other, and
   * outside a bound transaction the read returns nothing and raises nothing —
   * every person would look like a non-member. The org id from the request is
   * deliberately NOT bound as the active org: nothing has shown yet that the
   * person belongs to it.
   */
  async orgAccess(
    person: GatewayPersonDTO,
    organizationId: string,
    needsBilling: boolean,
  ): Promise<GatewayOrgAccess> {
    const membership = await withUserContext(person.id, (tx) =>
      organizationMembershipRepository.findByOrgAndUserWithOrgStateInTx(
        organizationId,
        person.id,
        tx,
      ),
    );
    if (!membership) throw new GatewayAccessError('not_a_member');
    if (membership.organization.suspendedAt) throw new GatewayAccessError('org_suspended');
    if (needsBilling && !orgCan(membership.role, 'manageBilling')) {
      throw new GatewayAccessError('billing_required');
    }
    return {
      person,
      organization: { id: membership.organization.id, name: membership.organization.name },
      role: membership.role,
    };
  },

  /**
   * The account answer: the person and every org they belong to, oldest
   * membership first. A person who belongs to NO org is given one of their own
   * first (`ensureOwnOrganization`, in its own transaction), then the
   * memberships are listed again — a gateway customer may never open the Motir
   * page that repairs this.
   */
  async readAccount(person: GatewayPersonDTO): Promise<GatewayAccountDTO> {
    const list = () =>
      withUserContext(person.id, (tx) =>
        organizationMembershipRepository.findWithOrgStateByUser(person.id, tx),
      );
    let memberships = await list();
    if (memberships.length === 0) {
      // The call comes from the gateway's server, not the person's browser, so
      // there is no browser language to seed the org with: the column's `en`
      // default holds.
      await workspacesService.ensureOwnOrganization({ userId: person.id, userName: person.name });
      memberships = await list();
    }
    return toGatewayAccountDTO(person, memberships);
  },
};
