import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { workItemsService } from '@/lib/services/workItemsService';
import { createTestWorkItem, makeWorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

// MOTIR-13943: the rows that exist get the parent the import last gave their issue.
// The migration's own SQL runs here against real Postgres.

const MIGRATION_SQL = readFileSync(
  join(process.cwd(), 'prisma/migrations/20270102210000_imported_issue_parent_given/migration.sql'),
  'utf8',
);

beforeEach(async () => {
  await truncateAuthTables();
});

/** A child the import put under `source`, with the run that did it. */
async function setup() {
  const fx = await makeWorkItemFixture();
  const ctx = { userId: fx.ownerId, workspaceId: fx.workspaceId };
  const source = await createTestWorkItem(fx, { kind: 'story', title: 'Source' });
  const chosen = await createTestWorkItem(fx, { kind: 'story', title: 'Chosen' });
  const later = await createTestWorkItem(fx, { kind: 'story', title: 'Later' });
  const child = await createTestWorkItem(fx, { kind: 'task', title: 'Child' });
  const move = (parentId: string | null) =>
    workItemsService.updateWorkItem(child.id, { parentId }, ctx);
  await move(source.id);
  const run = await adminDb.import.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      source: 'jira',
      status: 'succeeded',
    },
  });
  const row = await adminDb.importedIssue.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      source: 'jira',
      externalId: 'ACME-2',
      workItemId: child.id,
      importId: run.id,
    },
  });
  const given = async () => {
    await adminDb.$executeRawUnsafe(MIGRATION_SQL);
    return (await adminDb.importedIssue.findUniqueOrThrow({ where: { id: row.id } }))
      .parentBeforeId;
  };
  return { source, chosen, later, move, run, row, given };
}

describe('the parent the import last gave, filled in for existing rows', () => {
  it('is the parent the issue has when nobody moved it', async () => {
    const { source, given } = await setup();
    expect(await given()).toBe(source.id);
  });

  it('is the one before the first move made since the import', async () => {
    const { source, chosen, later, move, given } = await setup();
    await move(chosen.id);
    await move(later.id);
    expect(await given()).toBe(source.id);
  });

  it('is the top level when the import left the issue there', async () => {
    const { chosen, move, run, row, given } = await setup();
    await move(null);
    const updatedAt = new Date();
    await adminDb.import.update({ where: { id: run.id }, data: { updatedAt } });
    await adminDb.importedIssue.update({ where: { id: row.id }, data: { updatedAt } });
    await move(chosen.id);
    expect(await given()).toBeNull();
  });

  it('is the parent the issue has now when the run is under way or was deleted', async () => {
    const { chosen, move, run, given } = await setup();
    await move(chosen.id);
    await adminDb.import.update({ where: { id: run.id }, data: { status: 'running' } });
    expect(await given()).toBe(chosen.id);
    await adminDb.import.delete({ where: { id: run.id } });
    expect(await given()).toBe(chosen.id);
  });

  it('leaves a row whose parent is still owed', async () => {
    const { row, given } = await setup();
    await adminDb.importedIssue.update({ where: { id: row.id }, data: { edgesPending: true } });
    expect(await given()).toBeNull();
  });
});
