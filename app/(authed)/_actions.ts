'use server';

import { cookies, headers } from 'next/headers';
import { getSession } from '@/lib/auth';
import { contentLanguageFromAcceptLanguage } from '@/lib/i18n/contentLanguage';
import { shouldUseSecureCookies } from '@/lib/e2eProdHarness';
import { workspacesService } from '@/lib/services/workspacesService';
import { organizationsService } from '@/lib/services/organizationsService';
import { projectsService } from '@/lib/services/projectsService';
import { resolveActiveOrganizationAsShell } from '@/lib/workspaces/tierDisclosure.server';
import { WORKSPACE_COOKIE_NAME } from '@/lib/workspaces';
import { ORGANIZATION_COOKIE_NAME } from '@/lib/organizations/cookie';
import { EntitlementExceededError } from '@/lib/billing/errors';
import type { EntitlementKind } from '@/lib/billing/entitlements';
import type { WorkspaceSummaryDTO } from '@/lib/dto/workspaces';
import type { OrganizationDTO } from '@/lib/dto/organizations';
import { toWorkspaceSummaryDTO } from '@/lib/mappers/workspaceMappers';

// Server Actions shared by the top-nav org control + workspace switcher. These
// are HTTP/transport only (per CLAUDE.md, Server Actions are a route-layer
// equivalent): they read the session, call exactly one service method, and set
// the active-tier cookie(s). No db.* and no $transaction here — the service
// owns those.

const COOKIE_OPTIONS = {
  httpOnly: false,
  sameSite: 'lax',
  secure: shouldUseSecureCookies(),
  path: '/',
} as const;

/**
 * Persist the active workspace selection. Validates that the signed-in user is
 * actually a member of the target before trusting the cookie — a forged value
 * can't pin the request to a workspace the user can't access (the
 * workspace-context middleware re-validates on read anyway, but setting an
 * invalid cookie would just silently fall back, so we refuse it here for a
 * clearer contract).
 */
export async function switchWorkspaceAction(workspaceId: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error('UNAUTHENTICATED');

  await workspacesService.assertMembership(session.user.id, workspaceId);

  const cookieStore = await cookies();
  cookieStore.set(WORKSPACE_COOKIE_NAME, workspaceId, COOKIE_OPTIONS);

  // 8.8.28 — switching to W means you start working in W's active project;
  // mirror it onto the global last-active pointer so re-login lands here. After
  // the cookie write, best-effort (never fails the switch).
  await projectsService.recordLastActiveProjectForWorkspace(session.user.id, workspaceId);
}

/**
 * The answer `createWorkspaceAction` gives. A §4.4 CAP REFUSAL is a legitimate
 * business-rule answer, not a fault, so it travels as a VALUE (MOTIR-5130) —
 * the same shape `items/actions.ts` `createIssueAction` already returns for the
 * §4.1 work-item cap. `entitlement` is the discriminator
 * `lib/billing/entitlements.ts` calls "the field on `EntitlementExceededError`
 * the UI keys its upgrade" prompt from, and the key both callers (OrgControl,
 * WorkspaceSwitcher) select the TRANSLATED refusal by (MOTIR-5133). `error` is
 * the server's English string and is not what a reader is shown.
 */
export type CreateWorkspaceResult =
  | { ok: true; workspace: WorkspaceSummaryDTO }
  | { ok: false; error: string; entitlement: EntitlementKind };

/**
 * Land the creator inside a workspace they have just created — by "New
 * workspace", or as the default workspace of a new organization (MOTIR-12789):
 * pin it as the active workspace, seed its default project, and record that
 * project as their last-active one.
 *
 * MOTIR-4870 — YOU ARE ALWAYS IN A PROJECT, and a new workspace is a door into a
 * project-less one (the others are registration and archiving the last
 * project). The project is seeded here rather than inside the service for the
 * same reason the default WORKSPACE is seeded in the auth hook rather than
 * inside the user insert: the service layer has no service-to-service edge to
 * spend on it, and `projectsService` already depends on `workspacesService`.
 *
 * The seed is BEST-EFFORT: the workspace is already committed and the cookie
 * already points at it, so a throw here would 500 a switch that has in fact
 * happened. The guarantee is the lazy self-heal in `getActiveProject`, which the
 * very next page render goes through.
 */
async function enterNewWorkspace(
  cookieStore: Awaited<ReturnType<typeof cookies>>,
  userId: string,
  workspaceId: string,
): Promise<void> {
  cookieStore.set(WORKSPACE_COOKIE_NAME, workspaceId, COOKIE_OPTIONS);
  try {
    await projectsService.ensureDefaultProject({ workspaceId, actorUserId: userId });
  } catch (err) {
    console.error(
      `[workspaces] default-project seed failed for workspace ${workspaceId}; ` +
        `the lazy self-heal will retry on the next active-project resolution.`,
      err,
    );
  }
  // 8.8.28 — the new workspace becomes active; record its active project for
  // the global last-active pointer. It resolves a real project now that the
  // seed above has run.
  await projectsService.recordLastActiveProjectForWorkspace(userId, workspaceId);
}

/**
 * Create a new workspace under the ACTIVE organization and switch to it (Story
 * 6.10.5 — the org menu's "New workspace" entry, the discoverable path to
 * reveal tier 2). The active org is the one the shell names
 * (`resolveActiveOrganizationAsShell` — the active workspace's org, else the org
 * cookie, membership-re-validated by the service); passing its id makes `createWorkspace` nest the
 * new workspace under it rather than minting a fresh org (the 6.10.4 org-aware
 * create path). Returns the new workspace summary so the client can reflect it
 * before router.refresh() re-renders the server tree.
 *
 * (The copy-on-create config clone — making the new workspace open already
 * configured like the source — is Subtask 6.10.9, layered on this path later.)
 */
export async function createWorkspaceAction(name: string): Promise<CreateWorkspaceResult> {
  const session = await getSession();
  if (!session) throw new Error('UNAUTHENTICATED');

  const trimmed = name.trim();
  if (!trimmed) throw new Error('EMPTY_NAME');

  // The org the SHELL names — the active workspace's org, the org cookie only as
  // the fallback (MOTIR-8778). The cookie alone is written only by the org menu,
  // so after a workspace move it can name the OTHER org, and the new workspace
  // (with its billing and members) would land in a tenant the header does not show.
  const { currentOrg: activeOrg } = await resolveActiveOrganizationAsShell(session.user.id);
  const cookieStore = await cookies();

  // MOTIR-5130 — the §4.4 cap (`entitlementsService.assertWithinWorkspaceCap`)
  // throws a TYPED `EntitlementExceededError` carrying the plan's limit and the
  // upgrade discriminator. Letting it escape a Server Action renders a 500,
  // which makes the opposite claim to the true one: a 500 says Motir
  // malfunctioned, where in fact the cap worked and the plan has a ceiling. The
  // `try` wraps ONLY this call, and only this error class is converted — every
  // other fault (including `CapLockUnavailableError`, which IS a server-side
  // invariant failure and maps to 500 by design) propagates untouched.
  let workspace;
  try {
    ({ workspace } = await workspacesService.createWorkspace({
      name: trimmed,
      ownerUserId: session.user.id,
      organizationId: activeOrg?.organization.id,
      // Read only when no org is active and a fresh one is minted (MOTIR-8093).
      contentLanguage: contentLanguageFromAcceptLanguage((await headers()).get('accept-language')),
    }));
  } catch (err) {
    if (err instanceof EntitlementExceededError) {
      return { ok: false, error: err.message, entitlement: err.entitlement };
    }
    throw err;
  }

  await enterNewWorkspace(cookieStore, session.user.id, workspace.id);

  return { ok: true, workspace: toWorkspaceSummaryDTO(workspace) };
}

/**
 * Switch the active organization (Story 6.10.5 — the org menu's "Switch
 * organization" section, shown only to a multi-org account). Sets the org
 * cookie AND re-points the workspace cookie to a workspace the user can reach
 * in the target org, so the active org and active workspace stay consistent
 * (the active workspace's org === the active org). The service re-validates
 * membership; a non-member resolve returns null and we no-op.
 */
export async function switchOrganizationAction(organizationId: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error('UNAUTHENTICATED');

  const active = await organizationsService.resolveActiveOrganization(
    session.user.id,
    organizationId,
  );
  // resolveActiveOrganization only returns the requested org when the user is a
  // member of it; a mismatch means a forged/stale id — refuse silently.
  if (!active || active.organization.id !== organizationId) return;

  const cookieStore = await cookies();
  cookieStore.set(ORGANIZATION_COOKIE_NAME, organizationId, COOKIE_OPTIONS);

  // Re-point the active workspace to one in the new org (the first the user is a
  // member of). An org-only member with no workspace there keeps no workspace
  // pinned — the shell shows the org with no workspace switcher.
  const workspaces = await workspacesService.listUserWorkspaces(session.user.id);
  const firstInOrg = workspaces.find((w) => w.organizationId === organizationId);
  if (!firstInOrg) {
    // MOTIR-8777 — CLEAR the old pin. Left in place it names the PREVIOUS
    // org's workspace, whose org outranks this cookie in the shell, and the
    // switch does nothing. (A new org comes with a workspace since MOTIR-12789,
    // but an org can still have none: its last workspace removed, or a
    // workspace-only member who belongs to none of them.)
    cookieStore.delete(WORKSPACE_COOKIE_NAME);
  } else {
    cookieStore.set(WORKSPACE_COOKIE_NAME, firstInOrg.id, COOKIE_OPTIONS);

    // 8.8.28 — the org switch re-points the active workspace; record THAT
    // workspace's active project as the global last-active pointer. Best-effort;
    // skipped implicitly when the org has no workspace (no firstInOrg).
    await projectsService.recordLastActiveProjectForWorkspace(session.user.id, firstInOrg.id);
  }
}

/**
 * What `createOrganizationAction` resolves to — the same shape as
 * `CreateWorkspaceResult`, for the same reason: the §4.5 cap's refusal is a
 * business answer, not a server fault (MOTIR-8779).
 */
export type CreateOrganizationResult =
  | { ok: true; organization: OrganizationDTO }
  | { ok: false; error: string; entitlement: EntitlementKind };

/**
 * Create a new organization (Story 6.10.5 — the org menu's "Create
 * organization") with the signed-in user as its owner, and make it the active
 * org. The org comes with its default workspace (MOTIR-12789), exactly as
 * signup's first org does, and the user lands inside it with a project to work
 * in — never in an org where nothing can be created. Returns the new org so the
 * client can reflect it before router.refresh().
 */
export async function createOrganizationAction(name: string): Promise<CreateOrganizationResult> {
  const session = await getSession();
  if (!session) throw new Error('UNAUTHENTICATED');

  const trimmed = name.trim();
  if (!trimmed) throw new Error('EMPTY_NAME');

  // MOTIR-8779 — the §4.5 gate (`entitlementsService.assertCanCreateOrganization`)
  // throws a typed `EntitlementExceededError` when the account is at its org
  // quota. Escaping a Server Action it renders a 500, which says Motir broke
  // when in fact the quota held. Converted here exactly as `createWorkspaceAction`
  // converts the workspace cap (MOTIR-5130): only this call, only this class.
  let created;
  try {
    created = await organizationsService.createOrganization({
      name: trimmed,
      actorUserId: session.user.id,
      contentLanguage: contentLanguageFromAcceptLanguage((await headers()).get('accept-language')),
    });
  } catch (err) {
    if (err instanceof EntitlementExceededError) {
      return { ok: false, error: err.message, entitlement: err.entitlement };
    }
    throw err;
  }

  const cookieStore = await cookies();
  cookieStore.set(ORGANIZATION_COOKIE_NAME, created.organization.id, COOKIE_OPTIONS);
  await enterNewWorkspace(cookieStore, session.user.id, created.defaultWorkspace.id);
  return { ok: true, organization: created.organization };
}
