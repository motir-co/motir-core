// What `GET /api/gateway/account` answers the gateway website's server (Story
// MOTIR-12632 · Subtask MOTIR-12642): who signed in, and every org they belong
// to, from which the website lets them choose. camelCase, the repo's convention.

import type { OrganizationRole } from '@/generated/prisma/client';

export interface GatewayPersonDTO {
  id: string;
  name: string;
  email: string;
  /**
   * Whether the person's platform role is `superadmin`. A support or operator
   * staff member, and everyone else, is false. It opens the gateway's admin
   * pages (Story MOTIR-13680); it grants nothing in Motir itself.
   */
  platformSuperadmin: boolean;
}

export interface GatewayOrganizationDTO {
  id: string;
  name: string;
  role: OrganizationRole;
  /** Whether the person may spend this org's money: owner and admin. */
  canManageBilling: boolean;
  /** A suspended org is listed, not hidden; the website says why it is closed. */
  suspended: boolean;
}

export interface GatewayAccountDTO {
  person: GatewayPersonDTO;
  /** Oldest membership first. Not paged: a person belongs to a handful of orgs. */
  organizations: GatewayOrganizationDTO[];
}
