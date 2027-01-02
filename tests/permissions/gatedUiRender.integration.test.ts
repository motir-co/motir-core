import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { projectsService } from '@/lib/services/projectsService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import {
  groupSettingsNav,
  hasVisibleSettingsArea,
  toSettingsNavPermissions,
  visibleSettingsNav,
} from '@/lib/settings/projectSettingsNav';
import { PROJECT_NAV_ACCESS, canOfferNavDestination } from '@/lib/settings/projectNavAccess';
import { isProjectKindInScope } from '@/lib/settings/projectKindScope';
import { resolveSettingsRefusal } from '@/app/(authed)/settings/project/_guard';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import type { WorkspaceContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { addToProjectAs } from '../helpers/workspaceRoleFixtures';

// Story MOTIR-2258 · Subtask MOTIR-2476 — RESOLUTION TO RENDER, end to end.
//
// The unit suites each mock one end: the registry tests hand the filters a set
// somebody typed, and the service tests stop at the set. This drives the whole
// path — a seeded membership row, through the real `getPermissionsDTO`, into the
// shell's actual filters — so a divergence anywhere along it fails here.
//
// Real Postgres, real services, no mocked policy. It is DB-backed and therefore
// runs in the Vitest integration job, not in the fast unit lane.

const PASSWORD = 'gated-ui-render-pass-123';

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const ctxFor = (userId: string, workspaceId: string): WorkspaceContext => ({ userId, workspaceId });

interface Seeded {
  projectId: string;
  workspaceId: string;
  ctxs: Record<'admin' | 'member' | 'viewer', WorkspaceContext>;
}

/** A workspace + open project with one actor at each built-in project role. */
async function seed(slug: string): Promise<Seeded> {
  const owner = await usersService.createUser({
    email: `owner-${slug}@ex.com`,
    password: PASSWORD,
    name: 'Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: `WS ${slug}`,
    ownerUserId: owner.id,
  });
  const project = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    name: `Project ${slug}`,
  });
  const ownerCtx = ctxFor(owner.id, workspace.id);

  async function actor(role: 'admin' | 'member' | 'viewer') {
    const user = await usersService.createUser({
      email: `${role}-${slug}@ex.com`,
      password: PASSWORD,
      name: role,
    });
    await workspacesService.addMember({ userId: user.id, workspaceId: workspace.id });
    await addToProjectAs({
      key: project.identifier,
      actorUserId: owner.id,
      ctx: ownerCtx,
      targetUserId: user.id,
      role,
    });
    return ctxFor(user.id, workspace.id);
  }

  return {
    projectId: project.id,
    workspaceId: workspace.id,
    ctxs: {
      admin: await actor('admin'),
      member: await actor('member'),
      viewer: await actor('viewer'),
    },
  };
}

/** Everything the shell decides for an actor, from their REAL resolved DTO. */
async function renderFor(projectId: string, ctx: WorkspaceContext) {
  const dto = await projectAccessService.getPermissionsDTO(projectId, ctx);
  const held = toSettingsNavPermissions(dto.permissions);
  return {
    dto,
    held,
    settingsEntries: visibleSettingsNav(held).map((e) => e.id),
    settingsGroups: groupSettingsNav(visibleSettingsNav(held)).map((g) => g.group),
    areaDoor: hasVisibleSettingsArea(held),
    navRows: PROJECT_NAV_ACCESS.filter((e) => canOfferNavDestination(e.href, held)).map(
      (e) => e.href,
    ),
  };
}

describe('a seeded role renders exactly what it holds', () => {
  it('a project ADMIN is offered the whole shell', async () => {
    const s = await seed('admin-path');
    const shell = await renderFor(s.projectId, s.ctxs.admin);

    // 12 → 13 (MOTIR-4925 · MOTIR-5170): the `approvals` room joined the `work`
    // group, gated on `workflow:manage`, which an admin holds. The number alone
    // cannot say WHICH entry moved it — so the membership assertion below is
    // what makes the count readable the next time it changes.
    //
    // 13 → 14 (MOTIR-4928 · MOTIR-5262): the `monitoring` room joined `general`,
    // gated on `integration:manage`, which an admin holds.
    //
    // 14 → 15 (MOTIR-4927 · MOTIR-4938): the `bugs` room joined `work`, gated on
    // `project:administer`, which an admin holds.
    //
    // 15 → 14 (MOTIR-6168 · MOTIR-6466): the `roles` room left project settings
    // for the workspace (`/settings/workspace/roles`).
    //
    // 14 → 15 (MOTIR-8830): the `translation` room joined `automation`, gated on
    // `project:administer` (view `project:browse`), which an admin holds.
    //
    // 15 → 16 (MOTIR-13810): the `phase` room joined `general`, gated on
    // `project:administer` (view `project:browse`), which an admin holds.
    expect(shell.settingsEntries.length).toBe(16);
    expect(shell.settingsEntries).not.toContain('roles');
    expect(shell.settingsEntries).toContain('approvals');
    expect(shell.settingsEntries).toContain('monitoring');
    expect(shell.settingsEntries).toContain('bugs');
    expect(shell.settingsGroups).toEqual(['general', 'access', 'work', 'automation']);
    expect(shell.areaDoor).toBe(true);
    // The build-directly-only App destination is not offered in a regular project
    // (MOTIR-13166), nor the live-only Releases in a Developing one (MOTIR-13855).
    expect(shell.navRows).toEqual(
      PROJECT_NAV_ACCESS.filter(
        (e) => isProjectKindInScope(e.projectKinds, 'regular') && !e.liveProjectsOnly,
      ).map((e) => e.href),
    );
    // …and a build-directly project is offered Build and Build history alone.
    expect(
      PROJECT_NAV_ACCESS.filter((e) =>
        canOfferNavDestination(e.href, shell.held, 'build_directly'),
      ).map((e) => e.href),
    ).toEqual(['/apps', '/apps/history']);
  });

  // ⚠️ RESTORED 2026-09-13 — the Approvals room is manage-only (MOTIR-4880 re-plan ·
  // MOTIR-5394); MOTIR-5278's browse view is reverted.
  // MOTIR-5278 had inverted this to "a settings area of ONE room — Approvals".
  // ⚠️ RE-STATED BY MOTIR-8830: the Translation room opens on `project:browse`, so
  // a member's settings area is ONE read-only room, not none.
  // MOTIR-13810: and the Phase room, on the same key.
  it('a project MEMBER gets a settings area of TWO rooms — Phase and Translation — and keeps every nav row but Code health', async () => {
    const s = await seed('member-path');
    const shell = await renderFor(s.projectId, s.ctxs.member);

    // The complaint the story was raised about: nine sections a member could
    // change nothing in.
    expect(shell.settingsEntries).toEqual(['phase', 'translation']);
    expect(shell.settingsGroups).toEqual(['general', 'automation']);
    expect(shell.areaDoor).toBe(true);

    // ⚠️ THE ONE ROW A MEMBER USED TO LOSE IS BACK (MOTIR-1768). This asserted
    // `not.toContain('/code-health')` — true of a destination that no longer
    // exists. `/code` is a room whose FIRST section is the project's repository
    // set and asserts nothing past browse; the `ai:configure` gate moved INSIDE
    // its Health section, which renders its own admin-only state. Gating the row
    // on the stricter of its two sections would hide the browse-reachable one
    // behind the admin-only one (`design/code-context` §2.1, §3.1).
    //
    // Nothing was widened: `aiConventionService` still asserts `ai:configure`,
    // and no member can read an audit.
    for (const href of [
      '/dashboard',
      '/items',
      '/boards',
      '/backlog',
      '/reports',
      '/triage',
      '/code',
    ]) {
      expect(shell.navRows, href).toContain(href);
    }
  });

  it('a project VIEWER loses the ONE destination that refuses them outright', async () => {
    const s = await seed('viewer-path');
    const shell = await renderFor(s.projectId, s.ctxs.viewer);

    // ⚠️ RESTORED 2026-09-13 — the Approvals room is manage-only (MOTIR-4880 re-plan ·
    // MOTIR-5394); MOTIR-5278's browse view is reverted.
    // MOTIR-5278 had set a viewer's `areaDoor` to true, with Approvals as its one
    // entry.
    // MOTIR-8830: a viewer holds `project:browse`, so the door is open onto the
    // read-only Phase (MOTIR-13810) and Translation rooms — and onto nothing else.
    expect(shell.settingsEntries).toEqual(['phase', 'translation']);
    expect(shell.areaDoor).toBe(true);
    // Three became two for the reason above: `/code` is browse-reachable, so a
    // viewer is offered the room and meets Health's own admin-only state inside
    // it rather than being denied the door (MOTIR-1768).
    // Two became ONE with MOTIR-6332: `/plans` opens on `plan:view_any`, which a
    // viewer holds (MOTIR-6328) — and so do Approvals and Runs, on theirs.
    for (const gone of ['/triage']) {
      expect(shell.navRows, gone).not.toContain(gone);
    }
    for (const room of ['/plans', '/approvals', '/runs']) {
      expect(shell.navRows, room).toContain(room);
    }
    expect(shell.navRows).toContain('/code');
    // …and keeps every read surface. The primary nav never renders empty for an
    // actor who reached this shell at all.
    expect(shell.navRows.length).toBeGreaterThan(5);
  });

  it('every settings entry an actor is OFFERED is one the guard would admit them to', async () => {
    // The agreement, driven from a real resolution rather than a typed set: what
    // the rail shows and what the destination admits cannot disagree.
    const s = await seed('agreement');
    for (const role of ['admin', 'member', 'viewer'] as const) {
      const shell = await renderFor(s.projectId, s.ctxs[role]);
      for (const entry of shell.settingsEntries) {
        expect(
          resolveSettingsRefusal(entry as never, shell.held, 'regular'),
          `${role} is offered "${entry}" and the guard refuses it`,
        ).toBeNull();
      }
    }
  });
});

describe('the cross-tenant arm — a foreign project resolves to nothing', () => {
  it('an actor from another workspace is offered no rail, no door and no rows', async () => {
    const mine = await seed('tenant-a');
    const theirs = await seed('tenant-b');

    // `resolveInputs` answers a foreign project as NOT FOUND before it reaches a
    // membership read — the shipped 404-before-403 posture, so the resolution
    // never even returns a set to render from. That IS the cross-tenant
    // guarantee at this layer: there is no path from a foreign id to a surface.
    await expect(
      projectAccessService.getPermissionsDTO(theirs.projectId, mine.ctxs.admin),
    ).rejects.toThrow(ProjectNotFoundError);
  });
});
