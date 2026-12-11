import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// Bug MOTIR-12789 — the BACKFILL that gives every organization with no
// workspace its default one. "Create organization" used to make the org and its
// owner membership only; production holds orgs made that way, which can hold no
// project until they get a workspace.
//
// ⚠️ The migration is READ FROM ITS FILE and executed verbatim, through the
// owner client the deploy runs migrations as. A test that retyped the SQL would
// pass while the shipped file drifted away.

const MIGRATION = path.join(
  process.cwd(),
  'prisma/migrations/20261212000000_default_workspace_for_empty_orgs/migration.sql',
);
const runBackfill = () => adminDb.$executeRawUnsafe(readFileSync(MIGRATION, 'utf8'));

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** An organization the way the old "Create organization" left it: owner, no workspace. */
async function orgWithoutWorkspace(slug: string, opts: { closing?: boolean } = {}) {
  const owner = await createTestUser();
  const org = await adminDb.organization.create({
    data: {
      name: `Org ${slug}`,
      slug,
      closingSince: opts.closing ? new Date() : null,
    },
  });
  await adminDb.organizationMembership.create({
    data: { organizationId: org.id, userId: owner.id, role: 'owner' },
  });
  return { org, owner };
}

const workspacesOf = (organizationId: string) =>
  adminDb.workspace.findMany({ where: { organizationId } });

describe('MOTIR-12789 — default workspace backfill', () => {
  it('gives an org with no workspace one named after it, on its slug, managed by its owner', async () => {
    const { org, owner } = await orgWithoutWorkspace('taq');

    await runBackfill();

    const [workspace, ...rest] = await workspacesOf(org.id);
    expect(rest).toHaveLength(0);
    expect(workspace).toMatchObject({ name: 'Org taq', slug: 'taq' });
    const members = await adminDb.workspaceMembership.findMany({
      where: { workspaceId: workspace!.id },
    });
    expect(members).toEqual([
      expect.objectContaining({ userId: owner.id, workspaceRole: 'manager', accessScope: 'full' }),
    ]);
  });

  it('suffixes the slug when a workspace already holds the org’s', async () => {
    const { org } = await orgWithoutWorkspace('nifer');
    const other = await orgWithoutWorkspace('elsewhere');
    await adminDb.workspace.create({
      data: { name: 'Squatter', slug: 'nifer', organizationId: other.org.id },
    });

    await runBackfill();

    const [workspace] = await workspacesOf(org.id);
    expect(workspace!.slug).toMatch(/^nifer-[0-9a-f]{4}$/);
  });

  it('leaves an org that already has a workspace alone', async () => {
    const { org } = await orgWithoutWorkspace('busy');
    await adminDb.workspace.create({
      data: { name: 'Existing', slug: 'busy-existing', organizationId: org.id },
    });

    await runBackfill();

    expect((await workspacesOf(org.id)).map((w) => w.name)).toEqual(['Existing']);
  });

  it('skips a closing org and an org with no owner', async () => {
    const { org: closing } = await orgWithoutWorkspace('closing', { closing: true });
    const ownerless = await adminDb.organization.create({
      data: { name: 'Ownerless', slug: 'ownerless' },
    });

    await runBackfill();

    expect(await workspacesOf(closing.id)).toHaveLength(0);
    expect(await workspacesOf(ownerless.id)).toHaveLength(0);
  });

  it('is idempotent: a second run creates nothing', async () => {
    const { org } = await orgWithoutWorkspace('again');

    await runBackfill();
    await runBackfill();

    expect(await workspacesOf(org.id)).toHaveLength(1);
    expect(await adminDb.workspaceMembership.count()).toBe(1);
  });
});
