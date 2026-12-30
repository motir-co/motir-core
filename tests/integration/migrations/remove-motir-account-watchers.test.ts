import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { MOTIR_SYSTEM_USER_EMAIL } from '@/lib/ai/systemPrincipal';
import { db } from '@/lib/db';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import { seedMotirAccount } from '../../helpers/motirAccount';
import { createTestWorkItem, makeWorkItemFixture } from '../../fixtures';

// Bug MOTIR-13820 — the forward, data-only migration that deletes the watcher rows the Motir
// system account already held. Real Postgres; the SQL is replayed verbatim, as the OWNER and as
// the non-bypass RUNTIME role — `watcher` has only a workspace-keyed policy, so under the runtime
// role only the per-workspace binding lets the DELETE through.

const MIGRATION_SQL = readFileSync(
  join(
    process.cwd(),
    'prisma/migrations/20261230210000_remove_motir_account_watchers/migration.sql',
  ),
  'utf8',
);

/** Replay the migration as the database OWNER — the deploy's role. */
const runAsOwner = () => adminDb.$executeRawUnsafe(MIGRATION_SQL);
/** Replay it as the NON-BYPASS runtime role, in one transaction so its local bindings hold. */
const runAsAppRole = () => db.$transaction((tx) => tx.$executeRawUnsafe(MIGRATION_SQL));

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** One item in its own workspace, watched by its owner and by `extraUserId` when given. */
async function watchedItem(name: string, identifier: string, extraUserId?: string) {
  const fx = await makeWorkItemFixture({ name, identifier });
  const item = await createTestWorkItem(fx, { kind: 'bug', title: `${name} bug` });
  const userIds = [fx.ownerId, ...(extraUserId ? [extraUserId] : [])];
  await adminDb.watcher.createMany({
    data: userIds.map((userId) => ({ workItemId: item.id, userId })),
  });
  return { itemId: item.id, ownerId: fx.ownerId };
}

const rosters = async () =>
  (await adminDb.watcher.findMany({ select: { workItemId: true, userId: true } }))
    .map((w) => `${w.workItemId}:${w.userId}`)
    .sort();

describe('remove_motir_account_watchers migration', () => {
  it('names the account by the address the application defines', () => {
    expect(MIGRATION_SQL).toContain(`'${MOTIR_SYSTEM_USER_EMAIL}'`);
  });

  it.each([
    ['the owner role', runAsOwner],
    ['the non-bypass runtime role', runAsAppRole],
  ])(
    'as %s, removes the account from every workspace and keeps every person',
    async (_name, run) => {
      const motirId = await seedMotirAccount();
      const a = await watchedItem('Alpha', 'ALPHA', motirId);
      const b = await watchedItem('Beta', 'BETA', motirId);
      const people = [`${a.itemId}:${a.ownerId}`, `${b.itemId}:${b.ownerId}`].sort();
      expect(await rosters()).toHaveLength(4);

      await run();
      expect(await rosters()).toEqual(people);

      // Idempotent: a second run changes nothing.
      await run();
      expect(await rosters()).toEqual(people);
    },
  );

  it('does nothing where the account does not exist', async () => {
    const a = await watchedItem('Alpha', 'ALPHA');
    await runAsAppRole();
    expect(await rosters()).toEqual([`${a.itemId}:${a.ownerId}`]);
  });
});
