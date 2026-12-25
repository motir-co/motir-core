import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureLegacyRoleStorage } from '../helpers/legacyRoleStorage';
import { db } from '@/lib/db';
import {
  BUILTIN_ROLE_PERMISSIONS,
  PUBLIC_PROJECT_PERMISSIONS,
} from '@/lib/permissions/builtinRoles';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { currentWorkerAdminUrl } from '../helpers/parallelDb';
import {
  makeTenant,
  restoreWorkspaceRoleNotNull,
  runMigrationFile,
  type Tenant,
} from './_workspaceRoleTenant';
import { writeLegacyAccessLevel } from '../helpers/legacyProjectAccess';

// The never-wider CHECK (Story MOTIR-6168 · Subtask MOTIR-6461) — the second
// migration, run over the mapping's fixture tenant exactly as `migrate deploy`
// runs it. Two halves:
//
//   * UNIT: the migration's literal sets. The built-ins must EQUAL
//     `BUILTIN_ROLE_PERMISSIONS`; the implicit set must equal a SNAPSHOT of
//     `IMPLICIT_WORKSPACE_MEMBER_PERMISSIONS` committed beside this test
//     (`fixtures/…at-7717433af.json`), because MOTIR-6459 deletes the constant in
//     this same branch and there is nothing left to import. The snapshot was read
//     from `git show 7717433af:lib/permissions/builtinRoles.ts`.
//   * INTEGRATION: the migration passes over the fixture, its NEW key function
//     equals the TypeScript `resolvePermissions` pair by pair (the cross-check
//     that pins the SQL copy of the resolver), a broken mapping makes it raise and
//     name the pair, and narrowed people carry `mapped_narrower` rows.

const MAPPING = '20260926100100_workspace_role_mapping';
const CHECK = '20260926100200_workspace_role_never_wider';
const SQL = readFileSync(
  path.join(process.cwd(), 'prisma/migrations', CHECK, 'migration.sql'),
  'utf8',
);

/** The `@set <name>` literal in the migration, sorted. */
function literal(name: string): string[] {
  const m = new RegExp(
    `-- @set ${name}[^\\n]*\\n\\s*WHEN '${name}' THEN ARRAY\\[([^\\]]*)\\]`,
  ).exec(SQL);
  if (!m) throw new Error(`no @set ${name} literal in the migration`);
  return [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort();
}

const sorted = (s: Iterable<string>) => [...s].sort();

/** `PUBLIC_PROJECT_PERMISSIONS` when this migration was written (before MOTIR-6642). */
const PUBLIC_SET_AT_MIGRATION = [
  'plan:view_any',
  'project:browse',
  'public_request:comment',
  'public_request:submit',
  'public_request:upvote',
  'run:view_any',
];

/**
 * Keys the role sets gained AFTER this migration was written. The migration is a
 * point in time and is not rewritten, so its role literals lack them; the live
 * constants are asserted to be exactly the literal plus these, and the SQL copy
 * of the resolver is compared with the TypeScript one minus these.
 * MOTIR-6872 — `instance:use` (agent instances), granted to member and above.
 * MOTIR-7277 — `page:view` (every built-in) and `page:edit` (member and above).
 * MOTIR-7419 — `page:delete`, the gated/admin set only.
 * MOTIR-13483 — `project:create` and `app:deploy`, the same.
 */
const KEYS_ADDED_AFTER_MIGRATION = {
  gated: ['instance:use', 'page:view', 'page:edit', 'page:delete', 'project:create', 'app:deploy'],
  member: ['instance:use', 'page:view', 'page:edit'],
  viewer: ['page:view'],
};
const ADDED_AFTER = new Set([
  ...KEYS_ADDED_AFTER_MIGRATION.gated,
  ...KEYS_ADDED_AFTER_MIGRATION.member,
  ...KEYS_ADDED_AFTER_MIGRATION.viewer,
]);

const implicitSnapshot = JSON.parse(
  readFileSync(
    path.join(__dirname, 'fixtures/implicit-workspace-member-permissions.at-7717433af.json'),
    'utf8',
  ),
) as { keys: string[] };

beforeEach(async () => {
  await truncateAuthTables();
  // The migration under test reads the legacy role storage MOTIR-6569 dropped;
  // rebuild it for the test (tests/helpers/legacyRoleStorage.ts).
  await ensureLegacyRoleStorage();
});

// The fixture drops MOTIR-6561's NOT NULL to seed pre-migration rows; put it back.
afterEach(async () => {
  await restoreWorkspaceRoleNotNull();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('the literal sets', () => {
  it('the built-ins equal BUILTIN_ROLE_PERMISSIONS (gated = admin = Manager)', () => {
    expect(sorted([...literal('gated'), ...KEYS_ADDED_AFTER_MIGRATION.gated])).toEqual(
      sorted(BUILTIN_ROLE_PERMISSIONS.admin),
    );
    expect(sorted([...literal('member'), ...KEYS_ADDED_AFTER_MIGRATION.member])).toEqual(
      sorted(BUILTIN_ROLE_PERMISSIONS.member),
    );
    expect(sorted([...literal('viewer'), ...KEYS_ADDED_AFTER_MIGRATION.viewer])).toEqual(
      sorted(BUILTIN_ROLE_PERMISSIONS.viewer),
    );
    // ⚠️ The public literal is a POINT IN TIME, like the implicit one below. The
    // migration ran with the public set as it stood before the Visitor role
    // (MOTIR-6642) added `approval:view_any` and `report:view`; the migration is
    // not rewritten, so its literal is pinned to that set and the live constant
    // is asserted to be exactly it plus those two — and MOTIR-7277's `page:view`,
    // which the Visitor takes from the Viewer set.
    expect(literal('public')).toEqual(sorted(PUBLIC_SET_AT_MIGRATION));
    expect(sorted(PUBLIC_PROJECT_PERMISSIONS)).toEqual(
      sorted([...PUBLIC_SET_AT_MIGRATION, 'approval:view_any', 'report:view', 'page:view']),
    );
  });

  it('the implicit set equals the committed snapshot of the retired constant', () => {
    expect(literal('implicit')).toEqual(sorted(implicitSnapshot.keys));
  });
});

/** The fixture tenant with a limited and a private project beside the two open ones. */
async function tenantWithLevels(): Promise<Tenant & { p3: { id: string; identifier: string } }> {
  const t = await makeTenant();
  // The mode beside the level is the one the mapping migration gives it (MOTIR-6686).
  await adminDb.project.update({ where: { id: t.p2.id }, data: { accessMode: 'members' } });
  // The rebuilt legacy level (legacyProjectAccess.ts): the role migration under test reads `limited` and `private` apart.
  await writeLegacyAccessLevel(adminDb, t.p2.id, 'limited');
  const p3 = await adminDb.project.create({
    data: {
      name: 'P3',
      slug: `wrm-p3-${t.p1.identifier}`,
      identifier: `${t.p1.identifier}P`,
      workspaceId: t.wsId,
      // The mode beside the level is the one the mapping migration gives it (MOTIR-6686).
      accessMode: 'members',
    },
  });
  // The rebuilt legacy level (legacyProjectAccess.ts): the role migration under test reads `limited` and `private` apart.
  await writeLegacyAccessLevel(adminDb, p3.id, 'private');
  // Only the plain member is added to the private project.
  await adminDb.projectMembership.create({
    data: { workspaceId: t.wsId, projectId: p3.id, userId: t.people.member! },
  });
  return { ...t, p3: { id: p3.id, identifier: p3.identifier } };
}

async function runCheck(): Promise<void> {
  await runMigrationFile(CHECK);
}

/** The error the check raises, or null if it passed. */
async function checkError(): Promise<string | null> {
  try {
    await runCheck();
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

describe('the check, over the mapping fixture', () => {
  it('PASSES, and NEW equals the TypeScript resolver for every (person, project) pair', async () => {
    const t = await tenantWithLevels();
    await runMigrationFile(MAPPING);
    expect(await checkError()).toBeNull();

    // Re-create the key functions WITHOUT the migration's closing DROPs, in one
    // session, and read the SQL copy of the new rule pair by pair.
    const withoutDrops = SQL.replace(/\nDO \$\$[\s\S]*$/, '\n');
    const client = new Client({ connectionString: currentWorkerAdminUrl() });
    await client.connect();
    try {
      await client.query(withoutDrops);
      // ⚠️ The `limited` project (p2) is left out since Story MOTIR-6169 ·
      // MOTIR-6543. This migration's NEW rule is the resolver as MOTIR-6459 left
      // it, where `limited` kept a non-added member's keys minus edit; the
      // resolver has since moved on — `limited` maps to Members only, so a member
      // who was not added holds nothing there. The migration is a point in time
      // and is not rewritten; the pair-by-pair agreement still holds for `open`
      // (→ Open to the workspace) and `private` (→ Members only), whose entry
      // rule did not change.
      const projects = [t.p1.id, t.p3.id];
      for (const [label, userId] of Object.entries(t.people)) {
        for (const projectId of projects) {
          const { rows } = await client.query<{ keys: string[] }>(
            'SELECT pg_temp.nw_new_keys($1, $2) AS keys',
            [userId, projectId],
          );
          const ts = await projectAccessService.getPermissions(projectId, {
            userId,
            workspaceId: t.wsId,
          });
          expect(sorted(rows[0]!.keys), `${label} in ${projectId}`).toEqual(
            sorted([...ts].filter((key) => !ADDED_AFTER.has(key))),
          );
        }
      }
    } finally {
      await client.end();
    }
  });

  it('writes mapped_narrower for every narrowed person with no report row yet, and no other row', async () => {
    const t = await tenantWithLevels();
    await runMigrationFile(MAPPING);
    const before = await adminDb.roleMigrationReport.count();
    await runCheck();
    const rows = await adminDb.roleMigrationReport.findMany({
      where: { reason: 'mapped_narrower' },
    });
    // The plain Viewer loses the implicit set's edit / comment / attach in the
    // open projects, and had no report row from the mapping. Everyone else who
    // narrowed (narrower, wider, custom, merged, sameName) already had one.
    expect(rows.map((r) => r.userId)).toEqual([t.people.viewer]);
    expect(await adminDb.roleMigrationReport.count()).toBe(before + 1);
    const lost = (rows[0]!.beforeJson as { narrowedIn: { projectKey: string; lost: string[] }[] })
      .narrowedIn;
    expect(lost.find((p) => p.projectKey === t.p1.identifier)?.lost).toContain('work_item:edit');
  });

  it('a Member never added to an OPEN project who gains sprint:manage there passes — the allowed class', async () => {
    const t = await tenantWithLevels();
    await runMigrationFile(MAPPING);
    const client = new Client({ connectionString: currentWorkerAdminUrl() });
    await client.connect();
    try {
      await client.query(SQL.replace(/\nDO \$\$[\s\S]*$/, '\n'));
      const old = await client.query<{ k: string[] }>('SELECT pg_temp.nw_old_keys($1, $2) AS k', [
        t.people.member,
        t.p1.id,
      ]);
      const now = await client.query<{ k: string[] }>('SELECT pg_temp.nw_new_keys($1, $2) AS k', [
        t.people.member,
        t.p1.id,
      ]);
      expect(old.rows[0]!.k).not.toContain('sprint:manage');
      expect(now.rows[0]!.k).toContain('sprint:manage');
    } finally {
      await client.end();
    }
    expect(await checkError()).toBeNull();
  });

  it('an org ADMIN holding a narrower workspace row is raised to Manager — the second decided class', async () => {
    const t = await tenantWithLevels();
    await adminDb.organizationMembership.update({
      where: { organizationId_userId: { organizationId: t.orgId, userId: t.people.member! } },
      data: { role: 'admin' },
    });
    await runMigrationFile(MAPPING);
    // The Member is now an org Admin: the new rule raises them to the Manager rail
    // (MOTIR-6168 overturned reading R1), which the old rule never did.
    expect(await checkError()).toBeNull();
  });

  it('is idempotent — a re-run over a checked database writes nothing', async () => {
    await tenantWithLevels();
    await runMigrationFile(MAPPING);
    await runCheck();
    const count = await adminDb.roleMigrationReport.count();
    await runCheck();
    expect(await adminDb.roleMigrationReport.count()).toBe(count);
  });
});

describe('the check refuses a broken mapping — and names the pair', () => {
  it('a former workspace Viewer written as Member makes it raise, naming the user, the project and a gained key', async () => {
    const t = await tenantWithLevels();
    await runMigrationFile(MAPPING);
    await adminDb.workspaceMembership.update({
      where: { userId_workspaceId: { userId: t.people.viewer!, workspaceId: t.wsId } },
      data: { workspaceRole: 'member' },
    });
    const message = await checkError();
    expect(message).toMatch(/MOTIR-6461/);
    expect(message).toContain(t.people.viewer!);
    expect(message).toContain(t.p1.identifier);
    expect(message).toMatch(/sprint:manage|work_item:triage|ai:plan/);
  });

  it('someone ADDED as a project viewer, written as Member (the narrowest step skipped), makes it raise', async () => {
    const t = await tenantWithLevels();
    await runMigrationFile(MAPPING);
    await adminDb.workspaceMembership.update({
      where: { userId_workspaceId: { userId: t.people.narrower!, workspaceId: t.wsId } },
      data: { workspaceRole: 'member' },
    });
    const message = await checkError();
    expect(message).toContain(t.people.narrower!);
    expect(message).toContain(t.p1.identifier);
  });
});
