import type {
  Organization,
  Prisma,
  Workspace,
  WorkspaceMembership,
} from '@/generated/prisma/client';
import type { Locale } from '@/lib/i18n/locales';
import { organizationRepository } from '@/lib/repositories/organizationRepository';
import { organizationMembershipRepository } from '@/lib/repositories/organizationMembershipRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { workspaceMembershipRepository } from '@/lib/repositories/workspaceMembershipRepository';
import { entitlementsService } from '@/lib/services/entitlementsService';
import { ORGANIZATION_ROLE } from '@/lib/organizations/roles';

// The two TENANT-ROOT inserts, shared by every path that creates a tenancy
// (MOTIR-12789). There are two such paths, and they must land the same shape:
//
//   * signup / the first workspace — `workspacesService.insertWorkspaceWithOwner`
//     with no `organizationId` mints an org AND its default workspace;
//   * the org menu's "Create organization" — `organizationsService.createOrganization`.
//
// The second used to insert the org and its owner membership only, so a new
// org held no workspace and nothing could be created in it: every project
// create answered `NO_WORKSPACE`. Both paths now call these two helpers, so an
// org can no longer be created without the workspace that makes it usable.
//
// They live here rather than in either service because `workspacesService`
// already imports `organizationsService`; putting them in either one would
// close an import cycle. Only repositories and the entitlement gate are
// imported below, so both services can depend on this module.
//
// ⚠️ NEITHER HELPER BINDS ANYTHING. The caller owns the transaction and the
// tenant-BOOTSTRAP bindings the INSERT policies key on — `app.user_id` and
// `app.bootstrap_slug` (MOTIR-2512 / MOTIR-2868) — because each slug-retry
// attempt opens a fresh transaction and must bind the slug it is attempting.

/**
 * Insert an organization with `ownerUserId` as its owner, behind the §4.5
 * org-creation gate (the first org is free; a 2nd+ needs a paid org — inert
 * off-cloud). The caller has bound `app.user_id` and `app.bootstrap_slug` to
 * this slug: the gate counts the actor's memberships through the `_or_own`
 * policy arm, so an unbound transaction would read zero and allow every org.
 */
export async function insertOrganizationWithOwner(
  input: { name: string; slug: string; ownerUserId: string; contentLanguage?: Locale },
  tx: Prisma.TransactionClient,
): Promise<Organization> {
  await entitlementsService.assertCanCreateOrganization(input.ownerUserId, tx);
  const organization = await organizationRepository.create(
    { name: input.name, slug: input.slug, contentLanguage: input.contentLanguage },
    tx,
  );
  await organizationMembershipRepository.create(
    { organizationId: organization.id, userId: input.ownerUserId, role: ORGANIZATION_ROLE.owner },
    tx,
  );
  return organization;
}

/**
 * Insert a workspace under `organizationId` with `managerUserId` as its
 * MANAGER — the creator is a new workspace's first and only member, and its
 * manager (Story MOTIR-6168 · MOTIR-6462; invited members default to `member`
 * in `workspacesService.addMember`). Gates nothing: a caller nesting under an
 * EXISTING org asserts the org capability and the workspace cap first, and a
 * caller minting the org has just made the creator its owner.
 */
export async function insertWorkspaceWithManager(
  input: { name: string; slug: string; organizationId: string; managerUserId: string },
  tx: Prisma.TransactionClient,
): Promise<{ workspace: Workspace; membership: WorkspaceMembership }> {
  const workspace = await workspaceRepository.create(
    { name: input.name, slug: input.slug, organizationId: input.organizationId },
    tx,
  );
  const membership = await workspaceMembershipRepository.create(
    { userId: input.managerUserId, workspaceId: workspace.id, workspaceRole: 'manager' },
    tx,
  );
  return { workspace, membership };
}
