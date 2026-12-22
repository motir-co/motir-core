// MOTIR-13154 — row-level security on `generation_manifest`: enabled and forced
// with a workspace arm, workspace A reads its own manifest, workspace B reads
// nothing and cannot write into A's repository.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { generationManifestRepository } from '@/lib/repositories/generationManifestRepository';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { RLS_DENIAL, isRlsDenial } from '../helpers/sqlstate';
import { armedTables, rlsEnabledTables } from './policyArms';

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** Run as the runtime role, bound to one workspace — the test connection is a
 *  superuser and bypasses row-level security. */
function asWorkspace<T>(
  workspaceId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
    await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
    return fn(tx);
  });
}

async function manifestIn(identifier: string) {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const row = await projectRepoSetService.addRow(
    fx.projectId,
    { role: 'web', name: 'app' },
    fx.ctx,
  );
  const manifest = await generationManifestService.recordManifest({
    workspaceId: fx.workspaceId,
    projectId: fx.projectId,
    projectRepositoryId: row.id,
    hostingUseCase: 'mvp',
    entities: [{ id: 'entity-a', name: 'A', filePath: 'prisma/schema/domain.prisma' }],
    screens: [],
  });
  return { fx, repositoryId: row.id, manifest };
}

describe('generation_manifest RLS', () => {
  it('is enabled and forced, with a workspace arm', async () => {
    expect((await rlsEnabledTables()).has('generation_manifest')).toBe(true);
    expect((await armedTables('app.workspace_id')).has('generation_manifest')).toBe(true);
    const forced = await adminDb.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname = 'generation_manifest' AND relforcerowsecurity`;
    expect(forced).toHaveLength(1);
    const policy = await adminDb.$queryRaw<{ policyname: string }[]>`
      SELECT policyname FROM pg_policies WHERE tablename = 'generation_manifest'`;
    expect(policy.map((p) => p.policyname)).toEqual(['generation_manifest_active_workspace']);
  });

  it('lets workspace A read its manifest and hides it from workspace B', async () => {
    const a = await manifestIn('AAA');
    const b = await manifestIn('BBB');
    const own = await asWorkspace(a.fx.workspaceId, (tx) =>
      generationManifestRepository.findByProjectRepository(a.repositoryId, tx),
    );
    expect(own?.id).toBe(a.manifest.id);
    const seenByB = await asWorkspace(b.fx.workspaceId, (tx) =>
      generationManifestRepository.findByProjectRepository(a.repositoryId, tx),
    );
    expect(seenByB).toBeNull();
    expect(
      await generationManifestService.findByRepository(b.fx.workspaceId, a.repositoryId),
    ).toBeNull();
  });

  it("refuses workspace B's insert for workspace A's repository, and its writes to A's row", async () => {
    const a = await manifestIn('AAA');
    const b = await manifestIn('BBB');
    const insert = asWorkspace(b.fx.workspaceId, (tx) =>
      tx.generationManifest.create({
        data: {
          workspaceId: a.fx.workspaceId,
          projectId: a.fx.projectId,
          projectRepositoryId: a.repositoryId,
          hostingUseCase: 'mvp',
        },
      }),
    );
    await expect(insert, RLS_DENIAL).rejects.toSatisfy(isRlsDenial);
    const touched = await asWorkspace(b.fx.workspaceId, async (tx) => ({
      updated: (
        await tx.generationManifest.updateMany({
          where: { id: a.manifest.id },
          data: { hostingUseCase: 'internal_tool' },
        })
      ).count,
      deleted: (await tx.generationManifest.deleteMany({ where: { id: a.manifest.id } })).count,
    }));
    expect(touched).toEqual({ updated: 0, deleted: 0 });
    const row = await adminDb.generationManifest.findUniqueOrThrow({
      where: { id: a.manifest.id },
    });
    expect(row.hostingUseCase).toBe('mvp');
  });

  it('reads nothing on the unbound singleton', async () => {
    await manifestIn('AAA');
    expect(await db.generationManifest.findMany()).toEqual([]);
  });
});
