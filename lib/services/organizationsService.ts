import { assertOrgNotClosing } from '@/lib/organizations/closingGuard';
import { type OrganizationRole, Prisma, type WorkspaceRole } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import type { Locale } from '@/lib/i18n/locales';
import { organizationRepository } from '@/lib/repositories/organizationRepository';
import { organizationMembershipRepository } from '@/lib/repositories/organizationMembershipRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { workspaceMembershipRepository } from '@/lib/repositories/workspaceMembershipRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { userRepository } from '@/lib/repositories/userRepository';
import { resolveRecipientLocale } from '@/lib/services/emailRecipientLocale';
import { withOrgContext } from '@/lib/organizations/context';
import { resolveOrganizationId } from '@/lib/github/resolveOrganizationId';
import { enqueueScaledTrackerSeatSync } from '@/lib/billing/seatSync';
import {
  insertOrganizationWithOwner,
  insertWorkspaceWithManager,
} from '@/lib/services/tenantProvisioning';
import { toWorkspaceDTO } from '@/lib/mappers/workspaceMappers';
import {
  bindWorkspaceContext,
  withUserContext,
  withWorkspaceContext,
} from '@/lib/workspaces/context';
import { isOrgOwnerRole, ORGANIZATION_ROLE } from '@/lib/organizations/roles';
import { orgCan } from '@/lib/organizations/capabilities';
import {
  AlreadyOrgMemberError,
  InvalidOwnershipTargetError,
  OrganizationNotFoundError,
  OrgInviteeNotFoundError,
  OrgSlugCollisionError,
  OwnerMembershipLockedError,
  OwnerOnlyByTransferError,
  OwnershipChangedError,
  OwnershipConfirmationMismatchError,
  OrganizationSuspendedError,
} from '@/lib/organizations/errors';
import { sendEvent } from '@/lib/jobs/sendEvent';
import { resolveBaseUrlTrimmed } from '@/lib/baseUrl';
import {
  assertOrgAdmin,
  assertOrgCapability,
  assertOrgMember,
} from '@/lib/services/organizationAccessService';
import {
  toCurrentOrganizationDTO,
  toOrganizationDTO,
  toOrgMemberDTO,
} from '@/lib/mappers/organizationMappers';
import type {
  CreatedOrganizationDTO,
  CurrentOrganizationDTO,
  OrganizationDTO,
  OrganizationSuspensionNoticeDTO,
  OrgFootprintDTO,
  OrgMemberDTO,
  OrgMemberPageDTO,
} from '@/lib/dto/organizations';

// Organizations service — the business logic + access gating that makes the
// org tier real (Story 6.10, Subtask 6.10.4). The org is the ROOT tenancy tier
// (Organization → N Workspace → Project) and the billing entity; this service
// owns:
//
//   * the ACCESS GATE (resolveWorkspaceAccess) — org membership gates workspace
//     access, and the org OWNER's and an org ADMIN's role composes ABOVE the
//     workspace role (the Manager on every workspace under the org — Story
//     MOTIR-6168, `role-model.md` AMENDMENT 1). A
//     non-org-member is denied with 404-not-403 (the cross-tenant no-leak rule).
//     This is the single shared helper the workspace-scoped guards
//     (workspacesService.assertMembership / getMemberRole / resolveActiveWorkspace)
//     and the 6.10.5 org-admin routes call — the 6.4 check is EXTENDED here, not
//     duplicated.
//   * org CRUD (create / rename) + membership management (add / remove /
//     change-role) with the asymmetric membership-direction invariant from
//     6.10.2 §5, and a last-owner guard;
//   * the cross-workspace member roster (keyset-paginated — the at-scale rule);
//   * the upward auto-join primitive (ensureOrgMembership) the workspace-add
//     flow calls so you can never be in a workspace without being in its org;
//   * resolving the active org + listing a user's orgs (for the shell switcher).
//
// 4-layer (CLAUDE.md): every write-flow is ONE prisma transaction (via the
// withOrgContext / db.$transaction wrappers); repositories are single-op; this
// service maps to DTOs before returning and throws typed errors the route layer
// (6.10.5) maps to HTTP.

const SLUG_MAX_LENGTH = 60;
const SLUG_SUFFIX_LENGTH = 4;
const SLUG_SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SLUG_RETRY_ATTEMPTS = 3;

// Default page size for the cross-workspace member roster. The caller (a route
// in 6.10.5) may pass its own `limit`; this is the fallback + a sane cap so a
// client can't request an unbounded page (defeating the at-scale rule).
const ROSTER_DEFAULT_LIMIT = 25;
const ROSTER_MAX_LIMIT = 100;

// The org-footprint summary caps the project-NAME sample (the at-scale rule,
// finding #57): the COUNTS stay exact, but only the first N names cross the
// boundary so a huge org can't return an unbounded list. A classification signal
// needs a representative handful, not every name.
const FOOTPRINT_PROJECT_NAME_CAP = 50;

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX_LENGTH);
  return slug || 'organization';
}

function randomSuffix(): string {
  let out = '';
  for (let i = 0; i < SLUG_SUFFIX_LENGTH; i++) {
    out += SLUG_SUFFIX_ALPHABET[Math.floor(Math.random() * SLUG_SUFFIX_ALPHABET.length)];
  }
  return out;
}

function isUniqueViolation(err: unknown): err is Prisma.PrismaClientKnownRequestError {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * The result of the workspace access gate. `granted` is implied by a non-null
 * return (null = no access → the caller raises 404). `effectiveRole` is the
 * WORKSPACE ROLE the actor effectively has AFTER composing the org role: the org
 * OWNER and an org ADMIN are `manager` on EVERY workspace under the org, member
 * or not; everyone else holds their own stored workspace role (Story MOTIR-6168
 * · MOTIR-6462).
 *
 * ⚠️ AN ORG ADMIN REACHES EVERY WORKSPACE AGAIN (Story MOTIR-6168). MOTIR-6308
 * raised the Owner alone, on reading R1 of `role-model.md`; the owner overturned
 * R1 at the MOTIR-6456 design gate on 2026-09-26 — an org Admin carries the
 * Manager role into every workspace of the org — and the record's AMENDMENT says
 * so.
 */
export interface WorkspaceAccess {
  organizationId: string;
  orgRole: OrganizationRole;
  /** The actor's OWN workspace role, or null when they hold no membership (an org Owner / Admin spanning the workspace by role). */
  workspaceRole: WorkspaceRole | null;
  /** The composed workspace role (org Owner or Admin ⇒ 'manager'). */
  effectiveRole: WorkspaceRole;
  /** True when the actor is the org's Owner. */
  isOrgOwner: boolean;
  /** True when the actor's ORG role reaches every workspace as its Manager — the Owner or an Admin. */
  reachesEveryWorkspace: boolean;
}

export const organizationsService = {
  // ── The access gate (the load-bearing helper) ──────────────────────────

  /**
   * Resolve `(userId)`'s access to `workspaceId`, composing the org tier over
   * the 6.4 workspace role. Returns null when access is DENIED — the caller
   * raises 404-not-403 so a cross-tenant workspace is indistinguishable from a
   * non-existent one (the no-leak rule). Access is granted when:
   *   - the workspace exists, AND
   *   - the actor is a member of the workspace's ORG (org membership gates
   *     workspace access — a stale workspace membership without org membership
   *     is DENIED), AND
   *   - either the actor is an org owner/admin (admin-equivalent on every
   *     workspace under the org, even with no workspace membership), OR the
   *     actor is a plain org member WITH a workspace membership in this
   *     workspace (an org member reaches only the workspaces they're explicitly
   *     added to — 6.10.2 §5).
   *
   * `tx` is optional: pass it when already inside a bound context (e.g.
   * workspacesService.resolveActiveWorkspace runs under withUserContext and the
   * candidate workspace is one the actor is a member of, so its rows are
   * RLS-visible). When omitted, the gate self-binds withWorkspaceContext so the
   * workspace + membership rows are visible under the non-bypass app role.
   */
  async resolveWorkspaceAccess(
    userId: string,
    workspaceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<WorkspaceAccess | null> {
    const run = async (t: Prisma.TransactionClient): Promise<WorkspaceAccess | null> => {
      const workspace = await workspaceRepository.findByIdInTx(workspaceId, t);
      if (!workspace) return null;

      const orgMembership = await organizationMembershipRepository.findByOrgAndUserWithOrgStateInTx(
        workspace.organizationId,
        userId,
        t,
      );
      // Org membership gates workspace access — no org membership ⇒ denied,
      // even if a (stale) workspace membership row exists.
      if (!orgMembership) return null;
      // A SUSPENDED organization refuses every one of its members, whatever
      // their role (MOTIR-748). Raised only AFTER membership is established, so
      // a non-member still gets the no-leak null (→ 404); a member gets the
      // dedicated ORGANIZATION_SUSPENDED refusal each door translates (403 on an
      // API, a redirect on a page). Every workspace-scoped door — the session
      // resolver, server actions, OAuth/MCP connections — reaches this gate.
      if (orgMembership.organization.suspendedAt) {
        throw new OrganizationSuspendedError(
          orgMembership.organization.id,
          orgMembership.organization.name,
        );
      }

      const workspaceMembership = await workspaceMembershipRepository.findByUserAndWorkspaceInTx(
        userId,
        workspaceId,
        t,
      );
      // The ceiling raise is the org OWNER's and every org ADMIN's (MOTIR-6168;
      // `role-model.md` AMENDMENT 2026-09-26, overturning reading R1, so
      // `organization-tier.md` §4 stands for Admins again).
      const isOrgOwner = isOrgOwnerRole(orgMembership.role);
      const reachesEveryWorkspace = isOrgOwner || orgMembership.role === ORGANIZATION_ROLE.admin;

      // Everyone else reaches only the workspaces they're a member of.
      if (!reachesEveryWorkspace && !workspaceMembership) return null;

      const workspaceRole = workspaceMembership?.workspaceRole ?? null;
      return {
        organizationId: workspace.organizationId,
        orgRole: orgMembership.role,
        workspaceRole,
        // The org Owner and an org Admin compose to the Manager; otherwise the
        // actor's own workspace role (guaranteed present in that branch).
        effectiveRole: reachesEveryWorkspace ? 'manager' : workspaceRole!,
        isOrgOwner,
        reachesEveryWorkspace,
      };
    };

    if (tx) return run(tx);
    return withWorkspaceContext({ userId, workspaceId }, run);
  },

  /**
   * Resolve `(userId)`'s access to an ORGANIZATION (not a workspace) — the gate
   * the org-admin-area reads (e.g. the 7.2.11 cost dashboard) reuse instead of
   * inventing a parallel check. Throws OrganizationNotFoundError (→ 404, the
   * no-leak rule) when the actor is not a member; otherwise returns their org
   * role + whether it is admin-equivalent (owner/admin). Read-only, under the
   * bound org context so the membership RLS policy admits the self-read.
   */
  async resolveOrgAccess(
    userId: string,
    organizationId: string,
  ): Promise<{ role: OrganizationRole; isOrgAdmin: boolean }> {
    return withOrgContext({ userId, organizationId }, async (tx) => {
      const role = await assertOrgMember(userId, organizationId, tx);
      return { role, isOrgAdmin: orgCan(role, 'manageOrgSettings') };
    });
  },

  // ── Org CRUD ────────────────────────────────────────────────────────────

  /**
   * Create a new organization with `actorUserId` as its owner AND its default
   * workspace, with the creator as that workspace's manager, in a single
   * transaction (MOTIR-12789) — the same shape the signup-time first org gets
   * from workspacesService.provisionForNewUser, through the same inserts
   * (`lib/services/tenantProvisioning.ts`). An org without a workspace can hold
   * no project, so creating one without the other left the creator stranded.
   * The workspace takes the org's name and slug, as signup's does. Slug is
   * derived from `name` with the same suffix-retry loop as workspace creation
   * (a fresh transaction per attempt — a P2002 poisons the current one). Used
   * for the multi-org case (a user creating a second org).
   */
  async createOrganization(input: {
    name: string;
    actorUserId: string;
    /**
     * The new org's content language (Story MOTIR-7731 · MOTIR-8093) —
     * `contentLanguageFromAcceptLanguage` of the creator's request. Omitted ⇒
     * the column default, `en`.
     */
    contentLanguage?: Locale;
  }): Promise<CreatedOrganizationDTO> {
    const base = slugify(input.name);
    let lastAttempt = base;
    for (let attempt = 0; attempt < SLUG_RETRY_ATTEMPTS; attempt++) {
      const slug = attempt === 0 ? base : `${base}-${randomSuffix()}`;
      lastAttempt = slug;
      try {
        const created = await db.$transaction(async (tx) => {
          // Bind the TENANT-BOOTSTRAP context (MOTIR-2512 / MOTIR-2868), exactly
          // as `workspacesService.insertWorkspaceWithOwner` does — this is the
          // org-tier half of the same problem: the write ESTABLISHES a tenant
          // rather than acting inside one, so there is no `app.organization_id`
          // to bind (the id does not exist until the INSERT runs) and
          // `withOrgContext` cannot be used. The bootstrap policies key on the
          // SLUG, which the caller chooses and is globally unique:
          //   * `organization_insert_bootstrap` — `slug = app.bootstrap_slug`
          //   * `org_membership_insert_active_or_bootstrap` — the second arm,
          //     `organizationId IN (SELECT id FROM organization WHERE slug =
          //     app.bootstrap_slug)`
          // and the RETURNING each `create` performs re-reads the row through
          // `organization_visible_bootstrap` (slug) and
          // `org_membership_visible_active_or_own` (`userId = app.user_id`),
          // which is why BOTH GUCs are bound and not just the slug.
          //
          // ⚠️ `app.user_id` is also what makes the entitlement gate below
          // MEAN anything. `assertCanCreateOrganization` counts the actor's
          // existing org memberships, and `org_membership_visible_active_or_own`
          // shows them only to `app.user_id` — so unbound the gate read ZERO
          // orgs for everyone and silently allowed every 2nd+ org it exists to
          // refuse. The denial this card was filed for is the loud half; this is
          // the quiet one.
          //
          // Bound INSIDE the retry loop's transaction on purpose: each attempt
          // opens a fresh tx (a P2002 poisons the current one) and must rebind to
          // the slug it is actually attempting. Set per-transaction, so it dies
          // with the tx and cannot leak into the connection's next use.
          await tx.$executeRaw`SELECT app_bind_local('app.user_id', ${input.actorUserId})`;
          await tx.$executeRaw`SELECT app_bind_local('app.bootstrap_slug', ${slug})`;

          // §4.5 org-creation gate (8.1.11): the first org is always free; a
          // 2nd+ requires the actor to own/admin a paid (active scaled-tracker)
          // org. Inert off-cloud. Throws EntitlementExceededError otherwise.
          const organization = await insertOrganizationWithOwner(
            {
              name: input.name,
              slug,
              ownerUserId: input.actorUserId,
              contentLanguage: input.contentLanguage,
            },
            tx,
          );
          // The default workspace (MOTIR-12789) shares the org's slug, which is
          // what the bootstrap binding above already names, so the workspace
          // and membership INSERT policies admit it without a second binding.
          // A collision on `workspace.slug` is a P2002 the retry loop below
          // handles exactly as it handles one on `organization.slug`.
          const { workspace } = await insertWorkspaceWithManager(
            {
              name: input.name,
              slug,
              organizationId: organization.id,
              managerUserId: input.actorUserId,
            },
            tx,
          );
          return { organization, workspace };
        });
        return {
          organization: toOrganizationDTO(created.organization),
          defaultWorkspace: toWorkspaceDTO(created.workspace),
        };
      } catch (err) {
        if (isUniqueViolation(err)) continue;
        throw err;
      }
    }
    throw new OrgSlugCollisionError(lastAttempt);
  },

  /**
   * Rename an organization. Requires the actor to be an org owner/admin. Runs
   * inside withOrgContext so the organization RLS mutate policy (which gates
   * UPDATE on the active-org GUC) permits the write.
   */
  async renameOrganization(input: {
    organizationId: string;
    actorUserId: string;
    name: string;
  }): Promise<OrganizationDTO> {
    const trimmed = input.name.trim();
    const org = await withOrgContext(
      { userId: input.actorUserId, organizationId: input.organizationId },
      async (tx) => {
        await assertOrgAdmin(input.actorUserId, input.organizationId, tx);
        await assertOrgNotClosing(input.organizationId, tx);
        return organizationRepository.update(input.organizationId, { name: trimmed }, tx);
      },
    );
    return toOrganizationDTO(org);
  },

  // ── Membership management (asymmetric direction, 6.10.2 §5) ───────────────

  /**
   * Add a user to the ORG with an org role — plus, at EXACTLY ONE workspace, that
   * workspace's membership (6.10.2 §5's count-1 arm, MOTIR-3501).
   *
   * §5's asymmetry is unchanged at every other count: adding to the org creates NO
   * workspace membership, because an org-only member in zero workspaces is a valid
   * state (a billing admin) and a plain org member reaches only workspaces they are
   * explicitly added to. That reasoning holds while the workspace tier offers a
   * CHOICE. §6 hides the tier entirely below two workspaces, so at count 1 the old
   * rule placed the invitee into a tier with no UI, no switcher and no
   * add-to-workspace action anywhere on the org roster — an onboarding dead end
   * whose only visible exit (create a workspace) splits the team in two.
   *
   * ⚠️ THE COUNT IS THE ORGANIZATION'S, NOT THE ACTOR'S, and that distinction is
   * the whole card. `workspace`'s RLS used to admit a row only via the caller's own
   * memberships, so this read answered with the ACTOR's slice — 1 where the truth
   * was 2 — and a count-1 predicate built on it would fire in a TWO-workspace org
   * whenever the inviting admin happened to belong to one of them, creating exactly
   * the membership §5 withholds. `workspace_org_member_read` (MOTIR-3512) is what
   * makes the honest count readable here. §6's DISCLOSURE arm reads the opposite
   * predicate — the VIEWER's count — and the two must not be unified; the ADR now
   * says which governs which.
   *
   * ⚠️ AND THE WRITE NEEDS `app.workspace_id` BOUND. `membership_insert_active_or_bootstrap`
   * gates the INSERT on `"workspaceId" = current_setting('app.workspace_id')`, which
   * an org context never binds — without the bind this raises `new row violates
   * row-level security policy for table "workspace_membership"`. This is the exact
   * downward mirror of `workspacesService.addMember`, which binds the ORG guc
   * mid-transaction for the upward auto-join. Same SECURITY constraint as that call:
   * the id comes from a TRUSTED resolution — the org's own workspace row, read
   * inside this transaction — never from request input.
   *
   * The actor must hold `manageOrgMembers` (an Owner or an Admin). A target role
   * of `owner` is refused with OwnerOnlyByTransferError (409): an organization
   * has exactly one Owner, and ownership moves only by transfer (MOTIR-6307).
   * Idempotency: a duplicate (organizationId, userId) raises
   * AlreadyOrgMemberError; a duplicate workspace membership is swallowed, exactly
   * as `ensureOrgMembership` does upward.
   */
  async addMember(input: {
    organizationId: string;
    userId: string;
    role: OrganizationRole;
    actorUserId: string;
  }): Promise<void> {
    try {
      await withOrgContext(
        { userId: input.actorUserId, organizationId: input.organizationId },
        async (tx) => {
          await assertOrgCapability(
            input.actorUserId,
            input.organizationId,
            'manageOrgMembers',
            tx,
          );
          if (input.role === ORGANIZATION_ROLE.owner) {
            throw new OwnerOnlyByTransferError(input.organizationId);
          }
          await assertOrgNotClosing(input.organizationId, tx);
          await organizationMembershipRepository.create(
            { organizationId: input.organizationId, userId: input.userId, role: input.role },
            tx,
          );

          // §5's count-1 arm. The read guards the write, so it takes `tx` and runs
          // in the same transaction — an org member must never exist without the
          // workspace row this arm owes them.
          const workspaces = await workspaceRepository.listByOrganization(input.organizationId, tx);
          if (workspaces.length !== 1) return;
          const sole = workspaces[0]!;

          // Bind the workspace GUC before the tenant-table statement, not after —
          // the INSERT policy reads it. `sole.id` came from the org's own row, one
          // statement up, which is the trusted resolution this helper requires.
          await bindWorkspaceContext(tx, sole.id);

          // ⚠️ CHECK FIRST — do NOT create-and-swallow-the-duplicate here. The
          // row legitimately already exists whenever the user was added to the
          // workspace DIRECTLY (which upward-joined them to the org) and is now
          // being given an explicit org role, so this is a common path rather
          // than a race. And catching a unique violation would not save it:
          // Postgres ABORTS the whole transaction on the failed statement, so
          // swallowing the error in JS leaves a dead transaction and the
          // org-membership INSERT above is rolled back at commit — measured, as
          // `the count-1 arm writes BOTH rows in ONE transaction` in
          // `tests/organizations-service.test.ts`, which returned 0 org
          // memberships against exactly that shape.
          const existing = await workspaceMembershipRepository.findByUserAndWorkspaceInTx(
            input.userId,
            sole.id,
            tx,
          );
          if (existing) return;

          await workspaceMembershipRepository.create(
            { userId: input.userId, workspaceId: sole.id, workspaceRole: 'member' },
            tx,
          );
        },
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AlreadyOrgMemberError(input.userId, input.organizationId);
      }
      throw err;
    }
    // The membership committed (a duplicate threw above) → resync the org's
    // scaled-tracker seat quantity (8.1.12). Best-effort + OUTSIDE the tx: a
    // billing failure must never roll back or fail the add.
    await enqueueScaledTrackerSeatSync(input.organizationId);
  },

  /**
   * Add a member to the org BY EMAIL — the org-admin "invite to organization"
   * surface (6.10.5). Resolves the email to an EXISTING Motir user, then runs
   * the same add-to-org flow as `addMember` (org-admin gate + create + the
   * AlreadyOrgMemberError mapping). Throws OrgInviteeNotFoundError when no
   * account matches: org membership is the root tenancy tier, so an org member
   * must already be a Motir user — brand-new people join by accepting a
   * WORKSPACE invite, which auto-enrols them in that workspace's org via the
   * upward invariant (6.10.2 §5i). The email lookup is unrelated reference data
   * (no write yet), so it reads off the singleton; `addMember` owns the
   * transaction + the gate.
   */
  async addMemberByEmail(input: {
    organizationId: string;
    email: string;
    role: OrganizationRole;
    actorUserId: string;
  }): Promise<void> {
    const user = await userRepository.findByEmail(input.email);
    if (!user) throw new OrgInviteeNotFoundError(input.email);
    await this.addMember({
      organizationId: input.organizationId,
      userId: user.id,
      role: input.role,
      actorUserId: input.actorUserId,
    });
  },

  /**
   * Change a member's org role between Admin and Member. Requires
   * `manageOrgMembers` (an Owner or an Admin). The Owner stays out of reach of
   * this path in both directions (MOTIR-6307):
   *   - a target role of `owner` → OwnerOnlyByTransferError (409) — ownership
   *     moves only by transfer;
   *   - a target who IS the Owner → OwnerMembershipLockedError (409), whoever is
   *     acting, the Owner included.
   * The target's row is read `FOR UPDATE` inside the transaction, so a transfer
   * committing concurrently cannot slip a new Owner under the check: the second
   * writer blocks, re-reads the committed role, and is refused.
   */
  async changeMemberRole(input: {
    organizationId: string;
    userId: string;
    role: OrganizationRole;
    actorUserId: string;
  }): Promise<void> {
    await withOrgContext(
      { userId: input.actorUserId, organizationId: input.organizationId },
      async (tx) => {
        await assertOrgCapability(input.actorUserId, input.organizationId, 'manageOrgMembers', tx);
        if (input.role === ORGANIZATION_ROLE.owner) {
          throw new OwnerOnlyByTransferError(input.organizationId);
        }
        await assertNotOwnerMembership(input.organizationId, input.userId, tx);
        await assertOrgNotClosing(input.organizationId, tx);
        await writeMembershipRole(input.organizationId, input.userId, input.role, tx);
      },
    );
  },

  /**
   * Remove a member from the org. Allowed for an org owner/admin, OR a member
   * removing themselves (self-leave). Removing from the org cascades loss of all
   * workspace access (the gate denies once the org membership is gone — 6.10.2
   * §5iii); we deliberately do NOT delete the workspace_membership rows (the
   * asymmetry: leaving a workspace doesn't drop org membership, and the gate is
   * what enforces access, not row presence). The OWNER's membership cannot be
   * removed by anyone, the Owner leaving included — OwnerMembershipLockedError
   * (409); the Owner leaves only by transferring first (MOTIR-6307). The target's
   * row is read `FOR UPDATE`, so a concurrent transfer serializes against it.
   * Idempotent: removing a non-member is a no-op.
   */
  async removeMember(input: {
    organizationId: string;
    userId: string;
    actorUserId: string;
  }): Promise<void> {
    await withOrgContext(
      { userId: input.actorUserId, organizationId: input.organizationId },
      async (tx) => {
        const isSelfLeave = input.actorUserId === input.userId;
        if (!isSelfLeave) {
          await assertOrgCapability(
            input.actorUserId,
            input.organizationId,
            'manageOrgMembers',
            tx,
          );
        }
        await assertNotOwnerMembership(input.organizationId, input.userId, tx);
        await assertOrgNotClosing(input.organizationId, tx);
        await organizationMembershipRepository.deleteByOrgAndUser(
          input.organizationId,
          input.userId,
          tx,
        );
      },
    );
    // The removal committed → resync the org's scaled-tracker seat quantity
    // (8.1.12). Best-effort + OUTSIDE the tx (a billing failure must never fail
    // the remove); idempotent absolute set, so a no-op remove resyncs harmlessly.
    await enqueueScaledTrackerSeatSync(input.organizationId);
  },

  /**
   * TRANSFER OWNERSHIP — the one door by which an organization's Owner changes
   * (Story MOTIR-6167 · Subtask MOTIR-6310). The Owner hands the role WHOLE to
   * another member and becomes an Admin; there is exactly one Owner before and
   * after, and never a moment with zero or two.
   *
   * Refusals, in the order they are checked:
   *   - a non-member actor → OrganizationNotFoundError (404); an Admin or Member
   *     → OrgForbiddenError (403) — `transferOwnership` is the Owner's alone;
   *   - the actor as the target → InvalidOwnershipTargetError('self') (422);
   *   - `confirmName` not EXACTLY the organization's current name →
   *     OwnershipConfirmationMismatchError (400). The server checks the typed
   *     confirmation, not only the dialog;
   *   - a target who is not a member → InvalidOwnershipTargetError('not_member');
   *   - the actor no longer the Owner once their row is LOCKED — a concurrent
   *     transfer committed first → OwnershipChangedError (409).
   *
   * ⚠️ ONE TRANSACTION, LOCK THEN RE-READ. Both membership rows are read
   * `FOR UPDATE` in a stable order (by user id, so two transfers touching the
   * same pair cannot deadlock), and the actor's role is re-read UNDER that lock:
   * the capability check above ran on an unlocked read, which a transfer racing
   * this one can have made stale. The loser blocks on the Owner's row, then sees
   * the committed role and is refused — it never writes.
   *
   * ⚠️ DEMOTE FIRST, THEN PROMOTE, so the one-owner partial unique index is
   * never violated mid-transaction (MOTIR-6307).
   *
   * The target's workspace memberships are untouched: an Owner reaches every
   * workspace by role (MOTIR-6308), which the new Owner inherits. Billing does
   * not move — the subscription belongs to the organization, not to a person
   * (`organization-tier.md` §3).
   *
   * After the commit, both people are emailed. Best-effort: a failed enqueue is
   * logged and never undoes the transfer.
   */
  async transferOwnership(input: {
    organizationId: string;
    actorUserId: string;
    toUserId: string;
    confirmName: string;
  }): Promise<void> {
    const organizationName = await withOrgContext(
      { userId: input.actorUserId, organizationId: input.organizationId },
      async (tx) => {
        await assertOrgCapability(input.actorUserId, input.organizationId, 'transferOwnership', tx);
        if (input.toUserId === input.actorUserId) {
          throw new InvalidOwnershipTargetError(input.organizationId, 'self');
        }
        const organization = await organizationRepository.findByIdInTx(input.organizationId, tx);
        if (!organization) throw new OrganizationNotFoundError(input.organizationId);
        if (input.confirmName !== organization.name) {
          throw new OwnershipConfirmationMismatchError();
        }
        // ⚠️ TRANSFER IS REFUSED WHILE THE ORG IS CLOSING, UNDER THE ORG ROW'S LOCK
        // (MOTIR-6399; `organization-deletion.md` §1). Scheduling a deletion takes the
        // same lock first, so the two cannot interleave: whichever commits first
        // wins, and the person who can cancel cannot change during the window.
        await organizationRepository.lockByIdForUpdate(input.organizationId, tx);
        await assertOrgNotClosing(input.organizationId, tx);

        // Lock both rows in a stable order, then decide on what is COMMITTED.
        const locked = new Map<string, Awaited<ReturnType<typeof lockMembership>>>();
        for (const userId of [input.actorUserId, input.toUserId].sort()) {
          locked.set(userId, await lockMembership(input.organizationId, userId, tx));
        }
        if (!locked.get(input.toUserId)) {
          throw new InvalidOwnershipTargetError(input.organizationId, 'not_member');
        }
        if (locked.get(input.actorUserId)?.role !== ORGANIZATION_ROLE.owner) {
          throw new OwnershipChangedError(input.organizationId);
        }

        await writeMembershipRole(
          input.organizationId,
          input.actorUserId,
          ORGANIZATION_ROLE.admin,
          tx,
        );
        await writeMembershipRole(
          input.organizationId,
          input.toUserId,
          ORGANIZATION_ROLE.owner,
          tx,
        );
        return organization.name;
      },
    );

    await notifyOwnershipTransferred({
      organizationId: input.organizationId,
      organizationName,
      previousOwnerId: input.actorUserId,
      newOwnerId: input.toUserId,
    });
  },

  /**
   * The UPWARD auto-join primitive (6.10.2 §5i): ensure `userId` has an
   * OrganizationMembership in `organizationId`, creating a `member`-role row if
   * absent. Idempotent (a duplicate create is swallowed). Called by the
   * workspace-add flow (workspacesService.addMember / workspace creation) INSIDE
   * its transaction so "you cannot be in a workspace without being in its org"
   * holds atomically. Takes the caller's `tx`; does not own a transaction.
   */
  async ensureOrgMembership(
    userId: string,
    organizationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const existing = await organizationMembershipRepository.findByOrgAndUserInTx(
      organizationId,
      userId,
      tx,
    );
    if (existing) return;
    try {
      await organizationMembershipRepository.create(
        { organizationId, userId, role: ORGANIZATION_ROLE.member },
        tx,
      );
    } catch (err) {
      // A concurrent add lost the race to the unique (organizationId, userId) —
      // the invariant still holds (the row now exists), so treat as a no-op.
      if (!isUniqueViolation(err)) throw err;
    }
  },

  // ── The active org + the user's orgs (the shell switcher) ─────────────────

  /** Every organization the user belongs to (for the org switcher). */
  async listUserOrganizations(userId: string): Promise<OrganizationDTO[]> {
    const orgs = await withUserContext(userId, (tx) =>
      organizationMembershipRepository.findOrganizationsByUser(userId, tx),
    );
    return orgs.map(toOrganizationDTO);
  },

  /**
   * The member-side SUSPENDED notice (MOTIR-752): whether `organizationId` is a
   * suspended organization the user belongs to, and which of their other
   * organizations are open to switch to. One membership read under the user's
   * own RLS context — an organization the user does not belong to is never
   * named, so a forged `?org=` learns nothing.
   */
  async getSuspensionNotice(
    userId: string,
    organizationId: string | null,
  ): Promise<OrganizationSuspensionNoticeDTO> {
    const orgs = await withUserContext(userId, (tx) =>
      organizationMembershipRepository.findOrganizationsByUser(userId, tx),
    );
    const named = organizationId
      ? orgs.find((o) => o.id === organizationId && o.suspendedAt !== null)
      : undefined;
    return {
      organization: named ? toOrganizationDTO(named) : null,
      alternatives: orgs.filter((o) => o.suspendedAt === null).map(toOrganizationDTO),
    };
  },

  /**
   * Resolve the user's active organization (the preferred one if they belong to
   * it, else their first membership) plus their org role in it. Returns null
   * when the user belongs to no org. Reads under withUserContext so the
   * membership-scoped RLS policies bite on the non-bypass app role.
   */
  async resolveActiveOrganization(
    userId: string,
    preferredOrganizationId?: string | null,
  ): Promise<CurrentOrganizationDTO | null> {
    return withUserContext(userId, async (tx) => {
      if (preferredOrganizationId) {
        const pinned = await organizationMembershipRepository.findByOrgAndUserInTx(
          preferredOrganizationId,
          userId,
          tx,
        );
        if (pinned) {
          const org = await organizationRepository.findByIdInTx(preferredOrganizationId, tx);
          if (org) return toCurrentOrganizationDTO(org, pinned.role);
        }
      }
      const orgs = await organizationMembershipRepository.findOrganizationsByUser(userId, tx);
      const first = orgs[0];
      if (!first) return null;
      const membership = await organizationMembershipRepository.findByOrgAndUserInTx(
        first.id,
        userId,
        tx,
      );
      return membership ? toCurrentOrganizationDTO(first, membership.role) : null;
    });
  },

  /**
   * THE ORGANIZATION THAT OWNS A WORKSPACE — the answer a surface needs when its
   * subject is a PROJECT or a WORKSPACE rather than the reader (MOTIR-4801).
   *
   * ⚠️ IT IS NOT `resolveActiveOrganization` WITH A DIFFERENT ARGUMENT, and that
   * is the whole reason it exists. That method answers "which organization is
   * this ACTOR in?", and with no preference it falls through to `orgs[0]` — the
   * caller's FIRST membership, in row order. For a member of one organization it
   * is accidentally right, which is why two surfaces shipped calling it with
   * `null` for a question about a project; for a member of two it names a tenant
   * the project has nothing to do with, in every sentence on the page.
   *
   * A project belongs to a workspace and a workspace belongs to an organization
   * (`workspace.organizationId`, MOTIR-4649), so the WORKSPACE is the answer and
   * the actor's session is not part of the question.
   *
   * ⚠️ NO ROLE, deliberately. The callers name a tenant; attaching the actor's
   * org role would put an actor-scoped read back into an entity-scoped answer,
   * and returning null for a missing membership would blank the name for exactly
   * the reader the page is explaining itself to. `resolveActiveOrganization` is
   * still the right call for anything that IS about the actor — the org
   * switcher, the org settings panes, the tier disclosure.
   *
   * Reads under `withWorkspaceContext`, like `isOrgAdminForWorkspace`, which asks
   * the same question about the same workspace: the workspace row is admitted by
   * `workspace_active` (so an org admin who is not a workspace member still
   * resolves), and the organization row by `organization_membership_visible`,
   * which reads the `app.user_id` this context also binds. Throws through
   * `resolveOrganizationId` for a workspace id that names no row — a caller
   * error, never a state a guarded page can be in.
   */
  async resolveWorkspaceOrganization(
    userId: string,
    workspaceId: string,
  ): Promise<OrganizationDTO | null> {
    return withWorkspaceContext({ userId, workspaceId }, async (tx) => {
      const organizationId = await resolveOrganizationId(workspaceId, tx);
      const org = await organizationRepository.findByIdInTx(organizationId, tx);
      return org ? toOrganizationDTO(org) : null;
    });
  },

  // ── The cross-workspace member roster (paginated — the at-scale rule) ─────

  /**
   * One keyset-paginated page of the org's members ACROSS its workspaces: each
   * member, their org role, and which of the org's workspaces they belong to.
   * The actor must be a member of the org (a non-member raises
   * OrganizationNotFoundError → 404, the no-leak rule). NEVER loads the roster
   * whole (finding #57): `limit` is clamped to ROSTER_MAX_LIMIT and the page
   * carries a `nextCursor` for the next fetch.
   */
  async listMembers(input: {
    organizationId: string;
    actorUserId: string;
    limit?: number;
    cursor?: string | null;
    /** Name/email search and the Owner-less picker view (MOTIR-6313). */
    q?: string | null;
    excludeOwner?: boolean;
  }): Promise<OrgMemberPageDTO> {
    const filter = { q: input.q ?? null, excludeOwner: input.excludeOwner ?? false };
    const limit = Math.min(Math.max(input.limit ?? ROSTER_DEFAULT_LIMIT, 1), ROSTER_MAX_LIMIT);
    return withOrgContext(
      { userId: input.actorUserId, organizationId: input.organizationId },
      async (tx) => {
        await assertOrgMember(input.actorUserId, input.organizationId, tx);

        const page = await organizationMembershipRepository.findMembersByOrgPage(
          input.organizationId,
          limit,
          input.cursor ?? null,
          tx,
          filter,
        );
        const hasMore = page.length > limit;
        const rows = hasMore ? page.slice(0, limit) : page;
        const nextCursor = hasMore ? rows[rows.length - 1]!.id : null;
        const total = await organizationMembershipRepository.countByOrg(
          input.organizationId,
          tx,
          filter,
        );

        // Enrich each member with the org's workspaces they belong to. One read
        // for the org's workspaces + one for this page's memberships across them.
        const workspaces = await workspaceRepository.listByOrganization(input.organizationId, tx);
        const workspaceNameById = new Map(workspaces.map((w) => [w.id, w.name]));
        const memberships = await workspaceMembershipRepository.findByWorkspaceIdsAndUserIds(
          workspaces.map((w) => w.id),
          rows.map((r) => r.user.id),
          tx,
        );
        const workspacesByUser = new Map<string, { id: string; name: string }[]>();
        for (const m of memberships) {
          const list = workspacesByUser.get(m.userId) ?? [];
          list.push({ id: m.workspaceId, name: workspaceNameById.get(m.workspaceId) ?? '' });
          workspacesByUser.set(m.userId, list);
        }

        const members: OrgMemberDTO[] = rows.map((row) =>
          toOrgMemberDTO(row, workspacesByUser.get(row.user.id) ?? []),
        );
        return { members, nextCursor, total };
      },
    );
  },

  // ── The org footprint summary (the "how established is this org?" signal) ──

  /**
   * Summarize `(userId)`'s view of `organizationId`'s footprint — workspace /
   * project counts, a capped sample of project names, and the org-wide team
   * size — for the AI discovery classification (Subtask 7.3.45). The actor must
   * be a member of the org (a non-member raises OrganizationNotFoundError → 404,
   * the no-leak rule).
   *
   * Read AS the actor, honouring RLS exactly like the rest of this service:
   *   - `memberCount` is the ORG-WIDE team size — counted under the active-org
   *     context, where the org-membership policy admits every member's row.
   *   - `workspaces` is what the actor can see in the org — the workspace policy
   *     admits the workspaces they're a member of (no app.workspace_id is bound
   *     here, so the membership branch is the one that bites).
   *   - PROJECTS are workspace-scoped under RLS (the project policy keys strictly
   *     on `app.workspace_id`), so they're counted by ENTERING each workspace's
   *     context — one bound transaction per workspace. `projectNames` is capped
   *     (FOOTPRINT_PROJECT_NAME_CAP) while `projectCount` stays exact.
   *
   * No cross-tenant bypass: an org's footprint is summarised only from rows the
   * token's user could already read, the same posture as the read-back surface.
   */
  async summarizeOrgFootprint(input: {
    userId: string;
    organizationId: string;
  }): Promise<OrgFootprintDTO> {
    // Org-wide team size + the ORG's workspaces, in one bound transaction.
    // assertOrgMember gates access (404-not-403) before counting.
    //
    // This comment used to read "the actor's workspaces in the org", which was
    // an accurate description of a wrong answer: `workspace`'s RLS admitted a
    // row only via the caller's own memberships, so this read returned the
    // ACTOR's slice while the surface it feeds is an ORG footprint. MOTIR-3512
    // added `workspace_org_member_read`, so the query now returns what it always
    // meant to.
    const { organization, memberCount, workspaces } = await withOrgContext(
      { userId: input.userId, organizationId: input.organizationId },
      async (tx) => {
        await assertOrgMember(input.userId, input.organizationId, tx);
        const organization = await organizationRepository.findByIdInTx(input.organizationId, tx);
        if (!organization) throw new OrganizationNotFoundError(input.organizationId);
        const memberCount = await organizationMembershipRepository.countByOrg(
          input.organizationId,
          tx,
        );
        const workspaces = await workspaceRepository.listByOrganization(input.organizationId, tx);
        return { organization, memberCount, workspaces };
      },
    );

    // Projects: counted per workspace under the workspace context the project
    // RLS policy needs. The names sample is capped; the count is exact.
    let projectCount = 0;
    const projectNames: string[] = [];
    for (const workspace of workspaces) {
      const projects = await withWorkspaceContext(
        { userId: input.userId, workspaceId: workspace.id },
        (tx) => projectRepository.findByWorkspace(workspace.id, tx),
      );
      projectCount += projects.length;
      for (const project of projects) {
        if (projectNames.length < FOOTPRINT_PROJECT_NAME_CAP) projectNames.push(project.name);
      }
    }

    return {
      organization: toOrganizationDTO(organization),
      workspaceCount: workspaces.length,
      projectCount,
      projectNames,
      memberCount,
    };
  },
};

// ── Internal authorization helpers (read the actor's own membership; the
// org_membership RLS policy's userId branch admits it under the bound context) ─

/**
 * Refuse any change to the OWNER's own membership (MOTIR-6307): the Owner's row
 * moves only by transfer, which is what keeps the organization at exactly one
 * Owner and never zero. Reads the target row `FOR UPDATE` in the caller's
 * transaction (lock, then re-read, then decide): a transfer committing between a
 * plain read and this write would otherwise hand the role to the very row being
 * demoted or removed. A non-member target passes — the write that follows is then
 * a no-op or a not-found, as before.
 */
async function assertNotOwnerMembership(
  organizationId: string,
  targetUserId: string,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const target = await organizationMembershipRepository.findByOrgAndUserForUpdate(
    organizationId,
    targetUserId,
    tx,
  );
  if (target?.role === ORGANIZATION_ROLE.owner) {
    throw new OwnerMembershipLockedError(organizationId);
  }
}

/**
 * The ONE place an organization membership's role is written, so the one-Owner
 * index's refusal has one translation (MOTIR-6307). The partial unique index
 * `organization_membership_one_owner_key` allows at most one `owner` row per
 * organization; a write that would add a second — two promotions racing, a
 * transfer racing a raw write — is refused by the database whatever path it took.
 * An UPDATE of `role` cannot violate the only other unique key,
 * (organizationId, userId), so a P2002 on a write to `owner` IS that index, and
 * it surfaces as the typed 409 rather than a 500.
 *
 * Exported for the transfer service, which promotes the new Owner through it.
 */
export async function writeMembershipRole(
  organizationId: string,
  userId: string,
  role: OrganizationRole,
  tx: Prisma.TransactionClient,
): Promise<void> {
  try {
    await organizationMembershipRepository.updateRole(organizationId, userId, role, tx);
  } catch (err) {
    if (role === ORGANIZATION_ROLE.owner && isUniqueViolation(err)) {
      throw new OwnerOnlyByTransferError(organizationId);
    }
    throw err;
  }
}

function lockMembership(organizationId: string, userId: string, tx: Prisma.TransactionClient) {
  return organizationMembershipRepository.findByOrgAndUserForUpdate(organizationId, userId, tx);
}

/**
 * Email both sides of a committed ownership transfer (MOTIR-6310). Runs AFTER
 * the transaction and is best-effort: the transfer is the durable fact, and a
 * provider or queue failure must never be reported as a failed transfer — so a
 * failure is logged and swallowed, per recipient. The provider call itself runs
 * in the durable `email.send` job (enqueued, never sent inline).
 */
async function notifyOwnershipTransferred(input: {
  organizationId: string;
  organizationName: string;
  previousOwnerId: string;
  newOwnerId: string;
}): Promise<void> {
  try {
    // `user` carries no RLS, and these reads gate no write.
    const [previousOwner, newOwner] = await Promise.all([
      userRepository.findById(input.previousOwnerId),
      userRepository.findById(input.newOwnerId),
    ]);
    if (!previousOwner || !newOwner) return;
    const settingsUrl = `${resolveBaseUrlTrimmed()}/settings/organization`;
    const transferredAt = Date.now();
    for (const [recipient, audience] of [
      [newOwner, 'new-owner'],
      [previousOwner, 'previous-owner'],
    ] as const) {
      if (!recipient.email) continue;
      try {
        await sendEvent('email.send', {
          // Organization-scoped, not workspace-scoped: it has no single workspace.
          workspaceId: null,
          idempotencyKey: `ownership-transferred:${input.organizationId}:${transferredAt}:${audience}`,
          to: recipient.email,
          template: 'ownership-transferred',
          data: {
            audience,
            recipientName: recipient.name,
            organizationName: input.organizationName,
            previousOwnerName: previousOwner.name,
            newOwnerName: newOwner.name,
            settingsUrl,
            locale: await resolveRecipientLocale({ userId: recipient.id }),
          },
        });
      } catch (err) {
        console.error(
          '[organizationsService] the ownership-transferred email could not be enqueued; ' +
            'the transfer is committed',
          { organizationId: input.organizationId, audience, err },
        );
      }
    }
  } catch (err) {
    console.error(
      '[organizationsService] the ownership-transferred notification failed; ' +
        'the transfer is committed',
      { organizationId: input.organizationId, err },
    );
  }
}
