import type { User } from '@/generated/prisma/client';
import type {
  GatewayAccountDTO,
  GatewayOrganizationDTO,
  GatewayPersonDTO,
} from '@/lib/dto/gatewayAccount';
import { orgCan } from '@/lib/organizations/capabilities';
import type { OrgMembershipWithOrgState } from '@/lib/repositories/organizationMembershipRepository';

// Prisma → DTO for the gateway website's account read (Story MOTIR-12632 ·
// Subtask MOTIR-12642). Pure functions; the service calls them just before
// returning.

export function toGatewayPersonDTO(
  user: Pick<User, 'id' | 'name' | 'email' | 'platformRole'>,
): GatewayPersonDTO {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    platformSuperadmin: user.platformRole === 'superadmin',
  };
}

export function toGatewayOrganizationDTO(
  membership: OrgMembershipWithOrgState,
): GatewayOrganizationDTO {
  return {
    id: membership.organization.id,
    name: membership.organization.name,
    role: membership.role,
    canManageBilling: orgCan(membership.role, 'manageBilling'),
    suspended: membership.organization.suspendedAt !== null,
  };
}

export function toGatewayAccountDTO(
  person: GatewayPersonDTO,
  memberships: OrgMembershipWithOrgState[],
): GatewayAccountDTO {
  return { person, organizations: memberships.map(toGatewayOrganizationDTO) };
}
