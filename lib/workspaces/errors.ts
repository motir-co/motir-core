// Typed errors for the workspaces domain. Kept in their own file so
// callers — route handlers, server actions, server components — can
// import them without pulling in the Prisma client.
//
// Per CLAUDE.md, services throw typed errors with stable string `code`s;
// route handlers translate those codes to HTTP status codes.

export class SlugCollisionError extends Error {
  readonly code = 'SLUG_COLLISION' as const;
  constructor(slug: string) {
    super(`Could not generate a unique workspace slug after retries (last attempt: ${slug}).`);
    this.name = 'SlugCollisionError';
  }
}

export class AlreadyMemberError extends Error {
  readonly code = 'ALREADY_MEMBER' as const;
  constructor(userId: string, workspaceId: string) {
    super(`User ${userId} is already a member of workspace ${workspaceId}.`);
    this.name = 'AlreadyMemberError';
  }
}

export class NotAMemberError extends Error {
  readonly code = 'NOT_A_MEMBER' as const;
  constructor(userId: string, workspaceId: string) {
    super(`User ${userId} is not a member of workspace ${workspaceId}.`);
    this.name = 'NotAMemberError';
  }
}

/**
 * Thrown when a workspace-administrative action requires the MANAGER tier
 * (`owner` / `admin` — `isWorkspaceManager`) and the actor is a plain `member`
 * or a `viewer` (Story MOTIR-1215 · Subtask MOTIR-3645).
 *
 * The org-tier analogue is `OrgForbiddenError`, and the same 404-not-403 split
 * applies: a workspace the actor cannot SEE raises `NotAMemberError` (→ 404) so
 * a cross-tenant workspace stays indistinguishable from a missing one, while a
 * workspace they can see but may not administer raises THIS (→ 403).
 */
export class WorkspaceForbiddenError extends Error {
  readonly code = 'WORKSPACE_FORBIDDEN' as const;
  constructor(userId: string, workspaceId: string) {
    super(`User ${userId} lacks workspace-manager rights on workspace ${workspaceId}.`);
    this.name = 'WorkspaceForbiddenError';
  }
}

export class InviteTargetAlreadyMemberError extends Error {
  readonly code = 'ALREADY_MEMBER' as const;
  constructor(email: string, workspaceId: string) {
    super(`${email} is already a member of workspace ${workspaceId}.`);
    this.name = 'InviteTargetAlreadyMemberError';
  }
}

/**
 * A Limited member tried to send an invite (Story MOTIR-6169 · MOTIR-6546). A
 * contractor who enters only the projects they were added to must not be able to
 * bring in a colleague who arrives Full and sees every project they cannot — the
 * reference product's rule too (a Linear guest cannot invite). → 403.
 */
export class InviteNotAllowedForScopeError extends Error {
  readonly code = 'INVITE_NOT_ALLOWED_FOR_SCOPE' as const;
  constructor(userId: string, workspaceId: string) {
    super(
      `User ${userId} has Limited access to workspace ${workspaceId}, so cannot invite people.`,
    );
    this.name = 'InviteNotAllowedForScopeError';
  }
}

/** A Limited invite, or one naming projects, from someone who is not a Manager. → 403. */
export class InviteScopeForbiddenError extends Error {
  readonly code = 'INVITE_SCOPE_FORBIDDEN' as const;
  constructor(userId: string, workspaceId: string) {
    super(
      `Only a Manager of workspace ${workspaceId} can invite someone with Limited access or into specific projects (user ${userId} is not one).`,
    );
    this.name = 'InviteScopeForbiddenError';
  }
}

/**
 * Projects named on a FULL invite — meaningless, since Full already enters every
 * project that is not Members only, and a Members-only project is joined by
 * adding the person afterwards. → 400.
 */
export class InviteProjectsRequireLimitedError extends Error {
  readonly code = 'INVITE_PROJECTS_REQUIRE_LIMITED' as const;
  constructor() {
    super('Projects can only be named on an invite with Limited access.');
    this.name = 'InviteProjectsRequireLimitedError';
  }
}

/** A project named on an invite that is not a live project of this workspace. → 400. */
export class InviteProjectInvalidError extends Error {
  readonly code = 'INVITE_PROJECT_INVALID' as const;
  constructor(projectId: string) {
    super(`Project ${projectId} is not a live project of this workspace.`);
    this.name = 'InviteProjectInvalidError';
  }
}

export class InviteRateLimitedError extends Error {
  readonly code = 'RATE_LIMITED' as const;
  constructor(public readonly max: number) {
    super(`Already sent ${max} invites recently; please wait before sending another.`);
    this.name = 'InviteRateLimitedError';
  }
}

export class InviteExpiredOrMissingError extends Error {
  readonly code = 'INVITE_EXPIRED_OR_MISSING' as const;
  constructor() {
    super('Invite is expired or no longer valid.');
    this.name = 'InviteExpiredOrMissingError';
  }
}

export class InviteEmailMismatchError extends Error {
  readonly code = 'INVITE_EMAIL_MISMATCH' as const;
  constructor(public readonly inviteEmail: string) {
    super(`This invite is for ${inviteEmail}. Sign in with that address, or ask for a new invite.`);
    this.name = 'InviteEmailMismatchError';
  }
}

export class LastMemberError extends Error {
  readonly code = 'LAST_MEMBER' as const;
  constructor(workspaceId: string) {
    super(
      `Cannot leave workspace ${workspaceId}: you are the last member. ` +
        `Delete the workspace instead.`,
    );
    this.name = 'LastMemberError';
  }
}

export class InvalidEmailError extends Error {
  readonly code = 'INVALID_EMAIL' as const;
  constructor() {
    super('Email format is invalid.');
    this.name = 'InvalidEmailError';
  }
}

/**
 * The workspace named does not exist, or does not belong to the organization
 * the request addressed it through (MOTIR-6309 — the org-tier remove route).
 * Both read as 404: a workspace in another org must be indistinguishable from
 * one that does not exist.
 */
export class WorkspaceNotFoundError extends Error {
  readonly code = 'WORKSPACE_NOT_FOUND' as const;
  constructor(workspaceId: string) {
    super(`Workspace ${workspaceId} was not found.`);
    this.name = 'WorkspaceNotFoundError';
  }
}

/**
 * Account erasure may delete a workspace only when the leaving user is its SOLE
 * member (`design/settings/design-notes.md` → Data & privacy → DECISION 3;
 * MOTIR-6309). Raised,
 * under the membership lock, when a second member is present — a workspace
 * somebody else now shares is not the account's to delete.
 */
export class WorkspaceNotSoleMemberError extends Error {
  readonly code = 'WORKSPACE_NOT_SOLE_MEMBER' as const;
  constructor(userId: string, workspaceId: string) {
    super(`User ${userId} is not the sole member of workspace ${workspaceId}.`);
    this.name = 'WorkspaceNotSoleMemberError';
  }
}

/**
 * Authoring a workspace custom role — create, edit, delete — is the workspace
 * MANAGER's, or the org Owner's (Story MOTIR-6168 · MOTIR-6460). A ROLE check,
 * not a permission key: workspace administration belongs to the built-in
 * Manager, and a custom role carries project-scope keys only, so no custom role
 * can author roles. → 403.
 */
export class WorkspaceRoleForbiddenError extends Error {
  readonly code = 'WORKSPACE_ROLE_FORBIDDEN' as const;
  constructor(userId: string, workspaceId: string) {
    super(
      `User ${userId} is not a Manager of workspace ${workspaceId}, so cannot change its roles.`,
    );
    this.name = 'WorkspaceRoleForbiddenError';
  }
}

/** A second workspace custom role with a name the workspace already uses. → 409. */
export class WorkspaceRoleNameTakenError extends Error {
  readonly code = 'WORKSPACE_ROLE_NAME_TAKEN' as const;
  constructor(readonly roleName: string) {
    super(`This workspace already has a role called "${roleName}".`);
    this.name = 'WorkspaceRoleNameTakenError';
  }
}

/**
 * Deleting a workspace custom role somebody holds, with no role to move them
 * to. Carries the COUNT the confirmation dialog names, and nothing is written.
 * → 409.
 */
export class WorkspaceRoleInUseError extends Error {
  readonly code = 'WORKSPACE_ROLE_IN_USE' as const;
  constructor(
    readonly roleName: string,
    readonly count: number,
  ) {
    super(`"${roleName}" is held by ${count} member(s); choose a role to move them to.`);
    this.name = 'WorkspaceRoleInUseError';
  }
}

/**
 * A role change that would leave the workspace with no Manager (Story MOTIR-6168 ·
 * MOTIR-6463). → 409. Nothing is written.
 */
export class LastManagerError extends Error {
  readonly code = 'LAST_MANAGER' as const;
  constructor(workspaceId: string) {
    super(`Workspace ${workspaceId} needs at least one Manager.`);
    this.name = 'LastManagerError';
  }
}

/** The person whose role is being changed is not a member of this workspace. → 404. */
export class WorkspaceMemberNotFoundError extends Error {
  readonly code = 'WORKSPACE_MEMBER_NOT_FOUND' as const;
  constructor(userId: string, workspaceId: string) {
    super(`User ${userId} is not a member of workspace ${workspaceId}.`);
    this.name = 'WorkspaceMemberNotFoundError';
  }
}

/** A role value that is not Manager, Member or Viewer. → 422. */
export class InvalidWorkspaceRoleError extends Error {
  readonly code = 'INVALID_WORKSPACE_ROLE' as const;
  constructor(value: string) {
    super(`"${value}" is not a workspace role (manager, member or viewer).`);
    this.name = 'InvalidWorkspaceRoleError';
  }
}

/**
 * The person is the organization's Owner or an Admin, so they are a Manager of
 * every workspace of the org and their role here is not the workspace's to change
 * (MOTIR-6456 panel 6a; `role-model.md` AMENDMENT 1). → 409.
 */
/**
 * A member who is not a workspace Manager asked to change someone's access scope
 * (Story MOTIR-6169 · MOTIR-6545). → 403.
 */
export class AccessScopeForbiddenError extends Error {
  readonly code = 'ACCESS_SCOPE_FORBIDDEN' as const;
  constructor(userId: string, workspaceId: string) {
    super(
      `User ${userId} is not a Manager of workspace ${workspaceId}, so cannot change who may enter its projects.`,
    );
    this.name = 'AccessScopeForbiddenError';
  }
}

/** An access scope that is not `full` or `limited`. → 400. */
export class InvalidAccessScopeError extends Error {
  readonly code = 'INVALID_ACCESS_SCOPE' as const;
  constructor(scope: string) {
    super(`"${scope}" is not a valid access scope (use full or limited).`);
    this.name = 'InvalidAccessScopeError';
  }
}

/**
 * `limited` on a member whose effective role is Manager — including the org
 * Owner or an org Admin (Story MOTIR-6169 · MOTIR-6545). A Manager enters every
 * project, so a stored Limited would be a lie on their row. → 409.
 */
export class ScopeNotApplicableError extends Error {
  readonly code = 'SCOPE_NOT_APPLICABLE' as const;
  constructor(userId: string, workspaceId: string) {
    super(
      `User ${userId} is a Manager of workspace ${workspaceId} and enters every project, so an access scope does not apply.`,
    );
    this.name = 'ScopeNotApplicableError';
  }
}

export class OrgManagedWorkspaceRoleError extends Error {
  readonly code = 'ORG_MANAGED_WORKSPACE_ROLE' as const;
  constructor(userId: string, workspaceId: string) {
    super(
      `User ${userId} is an organization Owner or Admin, so is a Manager of workspace ` +
        `${workspaceId}; change their organization role instead.`,
    );
    this.name = 'OrgManagedWorkspaceRoleError';
  }
}

/**
 * The workspace-scoped permission refusal (MOTIR-13483) — `PermissionDeniedError`'s
 * twin for a question asked of a workspace rather than of a project. It carries the
 * KEY that is not held and names no role, because a custom role can hold a key too.
 * → 403.
 */
export class WorkspacePermissionDeniedError extends Error {
  readonly code = 'WORKSPACE_PERMISSION_DENIED' as const;
  constructor(
    readonly workspaceId: string,
    readonly permission: string,
  ) {
    super(`You do not hold the "${permission}" permission in workspace ${workspaceId}.`);
    this.name = 'WorkspacePermissionDeniedError';
  }
}

/** Which part of a workspace's hosting the teardown stopped at. */
export type WorkspaceHostingTeardownStep = 'previews' | 'production' | 'database' | 'repositories';

/**
 * A provider call failed while a workspace's hosted applications (MOTIR-13739) or
 * its Motir-hosted GitHub repositories (MOTIR-13741) were being removed before its
 * delete. The workspace and its hosting records are
 * kept, and the same delete run again finishes what is left. → 502. `detail` is
 * for the log and the deletion request, never for the person's screen.
 */
export class WorkspaceHostingTeardownError extends Error {
  readonly code = 'WORKSPACE_HOSTING_TEARDOWN_UNFINISHED' as const;
  constructor(
    readonly workspaceId: string,
    readonly step: WorkspaceHostingTeardownStep,
    readonly detail: string,
  ) {
    super(
      `The hosting teardown of workspace ${workspaceId} stopped at its ${step} step: ${detail}`,
    );
    this.name = 'WorkspaceHostingTeardownError';
  }
}

/** Why a workspace's hosting cannot be torn down right now. */
export type WorkspaceHostingBusyReason = 'handover' | 'release' | 'restarted';

/**
 * The workspace's hosting is in the middle of something a delete must not cut
 * across (MOTIR-13739): its AWS account is being handed to the customer
 * (`handover`), an application is releasing (`release`), or something was started
 * at a provider, or a repository was created, after the teardown and before the
 * delete (`restarted`). Nothing is
 * deleted; the same delete works once it settles. → 409.
 */
export class WorkspaceHostingBusyError extends Error {
  readonly code = 'WORKSPACE_HOSTING_BUSY' as const;
  constructor(
    readonly workspaceId: string,
    readonly reason: WorkspaceHostingBusyReason,
  ) {
    super(`Workspace ${workspaceId} cannot be deleted yet: ${BUSY_DETAIL[reason]}.`);
    this.name = 'WorkspaceHostingBusyError';
  }
}

const BUSY_DETAIL: Record<WorkspaceHostingBusyReason, string> = {
  handover: 'its AWS account is being handed over',
  release: 'one of its hosted applications is releasing',
  restarted: 'something it hosts is still running at a provider',
};
