// MOTIR-13154 — the generation manifest against real Postgres: the table shape
// and uniqueness, the round trip, both refusals and input validation.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import {
  GenerationManifestInvalidError,
  RepositoryAlreadyManifestedError,
} from '@/lib/generation/manifestErrors';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const entities = [
  { id: 'entity-loan', name: 'Loan', filePath: 'prisma/schema/domain.prisma' },
  { id: 'entity-item', name: 'Equipment Item', filePath: 'prisma/schema/domain.prisma' },
];
const screens = [
  { id: 'screen-loans', name: 'Loans', filePath: 'app/(authed)/(domain)/loans/page.tsx' },
];

async function repository(identifier = 'AAA', name = 'app') {
  const fx = await makeWorkItemFixture({ name: identifier, identifier });
  const row = await projectRepoSetService.addRow(fx.projectId, { role: 'web', name }, fx.ctx);
  return { fx, repositoryId: row.id };
}

const input = (
  r: Awaited<ReturnType<typeof repository>>,
  over: Partial<Parameters<typeof generationManifestService.recordManifest>[0]> = {},
) => ({
  workspaceId: r.fx.workspaceId,
  projectId: r.fx.projectId,
  projectRepositoryId: r.repositoryId,
  hostingUseCase: 'internal_tool',
  entities,
  screens,
  ...over,
});

describe('table shape', () => {
  it('has one unique row per repository, the run reference SET NULL and JSON arrays defaulting to empty', async () => {
    const columns = await adminDb.$queryRaw<
      { column_name: string; column_default: string | null; is_nullable: string }[]
    >`
      SELECT column_name, column_default, is_nullable FROM information_schema.columns
       WHERE table_name = 'generation_manifest'`;
    const by = Object.fromEntries(columns.map((c) => [c.column_name, c]));
    expect(Object.keys(by).sort()).toEqual([
      'created_at',
      'dispatch_run_id',
      'entities',
      'hosting_use_case',
      'id',
      'project_id',
      'project_repository_id',
      'screens',
      'workspace_id',
    ]);
    expect(by.dispatch_run_id?.is_nullable).toBe('YES');
    expect(by.entities?.column_default).toContain("'[]'");
    expect(by.screens?.column_default).toContain("'[]'");
    const constraints = await adminDb.$queryRaw<{ conname: string; def: string }[]>`
      SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'generation_manifest'::regclass`;
    const run = constraints.find((c) => c.conname === 'generation_manifest_dispatch_run_id_fkey');
    expect(run?.def).toContain('ON DELETE SET NULL');
    for (const name of ['workspace_id', 'project_id', 'project_repository_id']) {
      expect(
        constraints.find((c) => c.conname === `generation_manifest_${name}_fkey`)?.def,
      ).toContain('ON DELETE CASCADE');
    }
    const indexes = await adminDb.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'generation_manifest'`;
    expect(indexes.some((i) => /UNIQUE.*\(project_repository_id\)/.test(i.indexdef))).toBe(true);
  });

  it('refuses a second row for the same repository at the index and leaves the first as it was', async () => {
    const r = await repository();
    await generationManifestService.recordManifest(input(r));
    await expect(
      adminDb.generationManifest.create({
        data: {
          workspaceId: r.fx.workspaceId,
          projectId: r.fx.projectId,
          projectRepositoryId: r.repositoryId,
          hostingUseCase: 'mvp',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    const rows = await adminDb.generationManifest.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hostingUseCase).toBe('internal_tool');
  });
});

describe('recordManifest and findByRepository', () => {
  it('round-trips the use case, every entry unchanged and in order, and a null run', async () => {
    const r = await repository();
    const recorded = await generationManifestService.recordManifest(input(r));
    const found = await generationManifestService.findByRepository(
      r.fx.workspaceId,
      r.repositoryId,
    );
    expect(found).toEqual(recorded);
    expect(found).toMatchObject({
      hostingUseCase: 'internal_tool',
      entities,
      screens,
      dispatchRunId: null,
      projectRepositoryId: r.repositoryId,
    });
    expect(Number.isNaN(Date.parse(found!.createdAt))).toBe(false);
  });

  it('stores internal_tool and mvp respectively on two repositories', async () => {
    const a = await repository('AAA');
    const b = await repository('BBB');
    await generationManifestService.recordManifest(input(a, { hostingUseCase: 'internal_tool' }));
    await generationManifestService.recordManifest(
      input(b, { hostingUseCase: 'mvp', entities: [], screens: [] }),
    );
    expect(
      (await generationManifestService.findByRepository(a.fx.workspaceId, a.repositoryId))
        ?.hostingUseCase,
    ).toBe('internal_tool');
    const second = await generationManifestService.findByRepository(
      b.fx.workspaceId,
      b.repositoryId,
    );
    expect(second).toMatchObject({ hostingUseCase: 'mvp', entities: [], screens: [] });
  });

  it('stores the run it was given, and keeps the manifest with a null run when the run row goes', async () => {
    const r = await repository();
    const run = await adminDb.dispatchRun.create({
      data: {
        workspaceId: r.fx.workspaceId,
        projectId: r.fx.projectId,
        command: 'run',
        status: 'running',
      },
    });
    const recorded = await generationManifestService.recordManifest(
      input(r, { dispatchRunId: run.id }),
    );
    expect(recorded.dispatchRunId).toBe(run.id);
    await adminDb.dispatchRun.delete({ where: { id: run.id } });
    const after = await generationManifestService.findByRepository(
      r.fx.workspaceId,
      r.repositoryId,
    );
    expect(after).toMatchObject({ id: recorded.id, dispatchRunId: null });
  });

  it('narrows stored JSON that is not a well-formed entry list to what is well-formed', async () => {
    const r = await repository();
    await adminDb.generationManifest.create({
      data: {
        workspaceId: r.fx.workspaceId,
        projectId: r.fx.projectId,
        projectRepositoryId: r.repositoryId,
        hostingUseCase: 'mvp',
        entities: 'junk',
        screens: [null, { id: 1 }, entities[0]!],
      },
    });
    const found = await generationManifestService.findByRepository(
      r.fx.workspaceId,
      r.repositoryId,
    );
    expect(found).toMatchObject({ entities: [], screens: [entities[0]] });
  });

  it('returns null for a repository with no manifest', async () => {
    const r = await repository();
    expect(
      await generationManifestService.findByRepository(r.fx.workspaceId, r.repositoryId),
    ).toBeNull();
  });
});

describe('the once-per-repository refusal', () => {
  it('refuses a second record with the typed error, naming the standing manifest, and writes nothing', async () => {
    const r = await repository();
    const first = await generationManifestService.recordManifest(input(r));
    const second = generationManifestService.recordManifest(
      input(r, { hostingUseCase: 'mvp', entities: [] }),
    );
    await expect(second).rejects.toBeInstanceOf(RepositoryAlreadyManifestedError);
    await expect(second).rejects.toMatchObject({
      code: 'repository_already_manifested',
      projectRepositoryId: r.repositoryId,
      existingManifestId: first.id,
      reason: expect.stringContaining('change request'),
    });
    expect(await adminDb.generationManifest.count()).toBe(1);
    expect(
      await generationManifestService.findByRepository(r.fx.workspaceId, r.repositoryId),
    ).toEqual(first);
  });

  it('lets exactly one of two concurrent first builds through', async () => {
    const r = await repository();
    const results = await Promise.allSettled([
      generationManifestService.recordManifest(input(r)),
      generationManifestService.recordManifest(input(r)),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const refused = results.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toBeInstanceOf(RepositoryAlreadyManifestedError);
    expect(await adminDb.generationManifest.count()).toBe(1);
  });

  it('assertRepositoryHasNoManifest resolves for none and throws for one, writing no row either way', async () => {
    const r = await repository();
    await expect(
      generationManifestService.assertRepositoryHasNoManifest(r.fx.workspaceId, r.repositoryId),
    ).resolves.toBeUndefined();
    expect(await adminDb.generationManifest.count()).toBe(0);
    await generationManifestService.recordManifest(input(r));
    await expect(
      generationManifestService.assertRepositoryHasNoManifest(r.fx.workspaceId, r.repositoryId),
    ).rejects.toBeInstanceOf(RepositoryAlreadyManifestedError);
    expect(await adminDb.generationManifest.count()).toBe(1);
  });
});

describe('validation', () => {
  const invalid = async (over: Parameters<typeof input>[1], field: string) => {
    const r = await repository();
    const attempt = generationManifestService.recordManifest(input(r, over));
    await expect(attempt).rejects.toBeInstanceOf(GenerationManifestInvalidError);
    await expect(attempt).rejects.toMatchObject({ code: 'generation_manifest_invalid', field });
    expect(await adminDb.generationManifest.count()).toBe(0);
  };

  it('refuses a use case outside the vocabulary, including a camelCase spelling', async () => {
    await invalid({ hostingUseCase: 'internalTool' }, 'hostingUseCase');
    await invalid({ hostingUseCase: '' }, 'hostingUseCase');
  });

  it.each(['id', 'name', 'filePath'] as const)('refuses an entry missing %s', async (key) => {
    await invalid({ entities: [{ ...entities[0]!, [key]: ' ' }] }, `entities[0].${key}`);
    await invalid(
      { screens: [{ ...screens[0]!, [key]: undefined as never }] },
      `screens[0].${key}`,
    );
  });

  it('refuses an entry that is not an object, and lists that are not lists', async () => {
    await invalid({ entities: ['loan' as never] }, 'entities[0].id');
    await invalid({ entities: null as never }, 'entities');
    await invalid({ screens: {} as never }, 'screens');
  });

  it('refuses one id used twice across entities and screens', async () => {
    await invalid({ screens: [{ ...screens[0]!, id: 'entity-loan' }] }, 'screens[0].id');
    await invalid({ entities: [entities[0]!, entities[0]!] }, 'entities[1].id');
  });
});
