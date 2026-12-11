import type { Locale } from '@/lib/i18n/locales';
import type { WorkspaceDTO } from '@/lib/dto/workspaces';

// DTOs for the organization endpoints + org-admin surfaces (Story 6.10). These
// define EXACTLY what crosses the HTTP / Server-Action boundary — no Prisma
// model leaks. The org-admin UI (6.10.5) consumes these.

export interface OrganizationDTO {
  id: string;
  name: string;
  slug: string;
  /**
   * The language new work in this organisation is written in (Story MOTIR-7731).
   * Every member reads it; only an owner or admin changes it.
   */
  contentLanguage: Locale;
}

/**
 * What "Create organization" made (MOTIR-12789): the org and the default
 * workspace that comes with it, exactly as signup's first org does. The
 * caller pins `defaultWorkspace` as the active workspace, so the creator lands
 * somewhere they can create a project.
 */
export interface CreatedOrganizationDTO {
  organization: OrganizationDTO;
  defaultWorkspace: WorkspaceDTO;
}

/** One change of an organisation's content language, newest first (MOTIR-8094). */
export interface ContentLanguageChangeDTO {
  changedByUserId: string | null;
  fromLanguage: string;
  toLanguage: string;
  changedAt: string;
}

/**
 * The latest change of an organisation's content language, as the General
 * card's attribution line shows it (MOTIR-8095). `changedByLabel` is the
 * person's display name, else their email; null when that user no longer exists.
 */
export interface ContentLanguageLatestChangeDTO {
  fromLanguage: string;
  toLanguage: string;
  changedAt: string;
  changedByLabel: string | null;
}

/**
 * What the member-side SUSPENDED notice renders (`/organization-suspended`,
 * MOTIR-752; design `platform-admin` AMENDMENT 2026-10-03 Panel 3d).
 * `organization` is null unless the reader is a member of that organization AND
 * it is suspended — the page names nothing it would not already admit to.
 * `alternatives` are the reader's OTHER organizations that are not suspended,
 * which the page offers to switch to (the pinned cookie would otherwise keep
 * sending them back here).
 */
export interface OrganizationSuspensionNoticeDTO {
  organization: OrganizationDTO | null;
  alternatives: OrganizationDTO[];
}

// A workspace the member belongs to within the org, for the cross-workspace
// roster's "which workspaces" column (6.10.5 panel 3).
export interface OrgMemberWorkspaceDTO {
  id: string;
  name: string;
}

// One row of the cross-workspace member roster: a person in the org, their
// org-scoped role, and the org's workspaces they're a member of.
export interface OrgMemberDTO {
  userId: string;
  name: string;
  email: string;
  role: string;
  workspaces: OrgMemberWorkspaceDTO[];
}

// A page of the cross-workspace member roster — keyset-paginated (the at-scale
// rule, finding #57): a large org has hundreds of members across many
// workspaces, so the roster is NEVER loaded whole. `nextCursor` is the
// membership id to pass as `cursor` for the next page, or null at the end.
export interface OrgMemberPageDTO {
  members: OrgMemberDTO[];
  nextCursor: string | null;
  total: number;
}

// The active org plus the signed-in user's org-scoped role in it (for the shell
// org control + the org-admin gate in 6.10.5).
export interface CurrentOrganizationDTO {
  organization: OrganizationDTO;
  role: string;
}

// A COARSE summary of an organization's existing footprint — its workspace /
// project counts, a sample of project names, and its team size (Story 7.3 ·
// Subtask 7.3.45). It feeds a "how established is this org?" signal: the AI
// discovery classification weighs it, since an org already running several
// projects with a multi-person team skews startup/enterprise, not a first hobby
// project.
//
// Read AS the actor (the cross-tenant no-leak posture): `memberCount` is the
// org-wide team size (the org-membership policy admits every member under the
// active-org context), while `workspaceCount` / `projectCount` / `projectNames`
// reflect what the actor can see in the org — the workspaces they belong to and
// the projects within them. `projectNames` is a capped SAMPLE (the at-scale
// rule, finding #57 — never load an unbounded list); the counts are exact.
export interface OrgFootprintDTO {
  organization: OrganizationDTO;
  workspaceCount: number;
  projectCount: number;
  projectNames: string[];
  memberCount: number;
}
