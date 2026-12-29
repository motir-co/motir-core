import type {
  RoleMigrationReason,
  WorkspaceAccessScope,
  WorkspaceRole,
} from '@/generated/prisma/client';

// DTOs for the workspace endpoints + settings surfaces. These define
// EXACTLY what crosses the HTTP / Server-Action boundary — no Prisma
// model leaks. Add fields here when the UI needs them, never on raw
// Prisma rows in a service return type.

// ── GET /api/workspaces/current (Subtask 1.2.4) ──
export interface WorkspaceDTO {
  id: string;
  name: string;
  slug: string;
}

export interface MembershipDTO {
  id: string;
  /**
   * The caller's workspace role (MOTIR-6562). Replaces the legacy `role`, which
   * nothing writes any more and so would report the column default.
   */
  workspaceRole: WorkspaceRole;
  userId: string;
  workspaceId: string;
}

// The user's active workspace plus their membership in it.
export interface CurrentWorkspaceDTO {
  workspace: WorkspaceDTO;
  membership: MembershipDTO;
}

// ── Settings surfaces (Subtask 1.2.6) ──
export interface WorkspaceMemberDTO {
  userId: string;
  name: string;
  email: string;
  /**
   * The member's WORKSPACE role (Story MOTIR-6168 · MOTIR-6463) — their role in
   * every project of the workspace. A custom-role holder reads the custom role's
   * tier (`member`); `customRole` names the role itself.
   */
  workspaceRole: WorkspaceRole;
  /** The workspace custom role they hold, or null on a built-in. */
  customRole: { id: string; name: string } | null;
}

/**
 * A row of the workspace Members page (Story MOTIR-6169 · MOTIR-6545): the member
 * plus their ACCESS SCOPE and how many of the workspace's projects they were
 * added to — the page's "N projects" cell for a Limited member.
 */
export interface WorkspaceMemberWithAccessDTO extends WorkspaceMemberDTO {
  /** Full enters every project open to the workspace; Limited only the ones they were added to. */
  accessScope: WorkspaceAccessScope;
  /** How many projects of this workspace the member was added to. */
  addedProjectCount: number;
}

/** The answer to an access-scope change (MOTIR-6545): the scope as it now stands. */
export interface WorkspaceMemberAccessScopeDTO {
  userId: string;
  accessScope: WorkspaceAccessScope;
}

/** The answer to a role change (MOTIR-6463): the member's role as it now stands. */
export interface WorkspaceMemberRoleDTO {
  userId: string;
  workspaceRole: WorkspaceRole;
  customRole: { id: string; name: string } | null;
}

export interface WorkspaceSummaryDTO {
  id: string;
  name: string;
  slug: string;
}

/**
 * One row of the org Workspaces section (MOTIR-6309): a workspace in the
 * organization with the counts the section shows. `projectCount` includes
 * archived projects — it is the count removal REACHES (the same number the
 * remove confirmation states), not the count a picker would offer.
 */
export interface OrgWorkspaceRowDTO {
  id: string;
  name: string;
  slug: string;
  memberCount: number;
  projectCount: number;
  /**
   * The GitHub repositories Motir hosts that removing this workspace DELETES, by
   * the delete's own rules: one the customer connected, one its owner took over
   * and one another workspace's project uses are not in it (MOTIR-13767).
   */
  hostedRepoCount: number;
  createdAt: string;
  /**
   * Whether the viewer is on this workspace's roster. An org Owner / Admin
   * reaches it as its Manager either way; the row marks the ones they reach
   * only through the organization (MOTIR-6456 panel 6b).
   */
  viewerIsMember: boolean;
}

/** One keyset page of {@link OrgWorkspaceRowDTO}s. */
export interface OrgWorkspacePageDTO {
  workspaces: OrgWorkspaceRowDTO[];
  nextCursor: string | null;
  total: number;
}

// ── The workspace Members page's role surfaces (Story MOTIR-6168 · MOTIR-6465) ──

/** What the Members page needs beyond the member list to draw the role column. */
export interface MemberRoleContextDTO {
  /** Whether the viewer is a Manager of this workspace (their role, or the org's reach). */
  canManageRoles: boolean;
  /**
   * Whether the viewer may send an invite at all (Story MOTIR-6169 · MOTIR-6551,
   * design W9): a Manager, or a Full member (Full invites only). False for a
   * Limited member, who gets no Invite button.
   */
  canInvite: boolean;
  /** The projects a Limited invite may name — the Manager's; empty for anyone else. */
  inviteProjects: MemberAddedProjectDTO[];
  /**
   * The members who are the org's Owner or an Admin — a Manager of every
   * workspace by their org role, drawn locked at Manager (MOTIR-6456 panel 6a).
   */
  orgManagedUserIds: string[];
  /** The organization's name, for the locked row's reason. */
  organizationName: string;
  /** This workspace's custom roles, the picker's second group. */
  customRoles: { id: string; name: string }[];
}

/** A project a member was added to, as the Members page names it (MOTIR-6551). */
export interface MemberAddedProjectDTO {
  id: string;
  name: string;
  identifier: string;
}

/** What a person held before the move to workspace roles, as the report recorded it. */
export interface RoleMigrationBeforeDTO {
  /** The legacy workspace role (`owner` / `admin` / `member` / `viewer`), when recorded. */
  workspaceRole: string | null;
  /** Every project role held, when recorded. */
  projects: { projectKey: string; role: string | null; customRoleName: string | null }[];
  /** Where their keys narrowed (the never-wider check's rows). */
  narrowedIn: { projectKey: string; lost: string[] }[];
  /**
   * The ONE project an access row is about (`project_access_lost`, Story
   * MOTIR-6169 · MOTIR-6542 writes `{ projectKey, accessLevel }`), or null on
   * every role row.
   */
  projectKey: string | null;
}

/** One open row of the migration report. */
export interface RoleMigrationEntryDTO {
  id: string;
  userId: string;
  name: string;
  email: string;
  before: RoleMigrationBeforeDTO;
  afterRole: WorkspaceRole;
  /** The workspace custom role they were put on, if any. */
  afterCustomRoleName: string | null;
  reason: RoleMigrationReason;
}

/** One page of the report, and how many rows are open in all. */
export interface RoleMigrationPageDTO {
  entries: RoleMigrationEntryDTO[];
  total: number;
  nextCursor: string | null;
}
