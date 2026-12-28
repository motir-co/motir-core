// MOTIR-13580 — a change's manifest written over the repository's own row, on real
// Postgres: kept entries keep their ids, new ones keep the reported id, dropped ones go,
// and nothing is written for a malformed report or a repository with no manifest.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import {
  GenerationManifestInvalidError,
  GenerationManifestMissingError,
} from '@/lib/generation/manifestErrors';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { makeChangeApp, type TestRepository } from './jobFixtures';

let app: TestRepository;

beforeEach(async () => {
  await truncateAuthTables();
  app = await makeChangeApp('CHG', { manifest: false });
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const standing = {
  entities: [
    { id: 'ent-loan', name: 'Loan', filePath: 'prisma/schema/domain.prisma' },
    { id: 'ent-item', name: 'Item', filePath: 'prisma/schema/domain.prisma' },
  ],
  screens: [
    { id: 'scr-loans', name: 'Loans', filePath: 'app/(authed)/(domain)/loans/page.tsx' },
    { id: 'scr-items', name: 'Items', filePath: 'app/(authed)/(domain)/items/page.tsx' },
  ],
};

async function seed(over: Record<string, unknown> = standing) {
  return adminDb.generationManifest.create({
    data: {
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      projectRepositoryId: app.repositoryId,
      hostingUseCase: 'internal_tool',
      ...(over as typeof standing),
    },
  });
}
const update = (entities: unknown, screens: unknown) =>
  generationManifestService.updateManifestInPlace({
    workspaceId: app.workspaceId,
    projectRepositoryId: app.repositoryId,
    entities,
    screens,
  });
const rows = () => adminDb.generationManifest.findMany();

describe('updateManifestInPlace', () => {
  it('keeps a kept entry’s id, keeps a new entry’s reported id and drops what the report left out', async () => {
    const before = await seed();
    const dto = await update(
      [
        { id: 'reported-1', name: 'Loan', filePath: 'prisma/schema/domain.prisma' },
        { id: 'ent-borrower', name: 'Borrower', filePath: 'prisma/schema/domain.prisma' },
      ],
      [
        { id: 'reported-2', name: 'Loans', filePath: 'app/(authed)/(domain)/loans/page.tsx' },
        { id: 'scr-due', name: 'Due soon', filePath: 'app/(authed)/(domain)/due/page.tsx' },
      ],
    );
    expect(dto.id).toBe(before.id);
    expect(dto.entities.map((e) => [e.id, e.name])).toEqual([
      ['ent-loan', 'Loan'],
      ['ent-borrower', 'Borrower'],
    ]);
    expect(dto.screens.map((s) => [s.id, s.name])).toEqual([
      ['scr-loans', 'Loans'],
      ['scr-due', 'Due soon'],
    ]);
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: before.id,
      hostingUseCase: 'internal_tool',
      entities: dto.entities,
      screens: dto.screens,
    });
    expect(stored[0]!.createdAt).toEqual(before.createdAt);
  });

  it('matches by name within a kind only: a screen named like an entity is new', async () => {
    await seed();
    const dto = await update(
      [{ id: 'e', name: 'Loans', filePath: 'prisma/schema/domain.prisma' }],
      [{ id: 's', name: 'Loan', filePath: 'app/(authed)/(domain)/loan/page.tsx' }],
    );
    expect([dto.entities[0]!.id, dto.screens[0]!.id]).toEqual(['e', 's']);
  });

  it('keeps the new file path of a kept entry', async () => {
    await seed();
    const dto = await update(
      [{ id: 'x', name: 'Loan', filePath: 'prisma/schema/loans.prisma' }],
      [{ id: 'y', name: 'Loans', filePath: 'app/(authed)/(domain)/loans/page.tsx' }],
    );
    expect(dto.entities).toEqual([
      { id: 'ent-loan', name: 'Loan', filePath: 'prisma/schema/loans.prisma' },
    ]);
  });

  it('reads a standing manifest of another shape as holding nothing to keep', async () => {
    await seed({ entities: { not: 'a list' }, screens: [null, 'x', { id: '', name: 'Loans' }] });
    const dto = await update(
      [{ id: 'e', name: 'Loan', filePath: 'a.prisma' }],
      [{ id: 's', name: 'Loans', filePath: 'page.tsx' }],
    );
    expect([dto.entities[0]!.id, dto.screens[0]!.id]).toEqual(['e', 's']);
  });

  it.each([
    ['entities that are not a list', 'nope', []],
    ['a missing id', [{ name: 'Loan', filePath: 'a' }], []],
    ['an empty name', [{ id: 'a', name: ' ', filePath: 'a' }], []],
    ['a missing file path', [], [{ id: 'a', name: 'Loans' }]],
    ['an entry that is not an object', [7], []],
    [
      'two entries sharing an id',
      [{ id: 'same', name: 'A', filePath: 'a' }],
      [{ id: 'same', name: 'B', filePath: 'b' }],
    ],
    [
      'a new entry reported under an id a kept entry holds',
      [
        { id: 'r1', name: 'Loan', filePath: 'a' },
        { id: 'ent-loan', name: 'Borrower', filePath: 'a' },
      ],
      [],
    ],
  ])('refuses %s and writes nothing', async (_name, entities, screens) => {
    const before = await seed();
    await expect(update(entities, screens)).rejects.toBeInstanceOf(GenerationManifestInvalidError);
    expect(await rows()).toEqual([before]);
  });

  it('refuses a repository with no manifest and writes nothing', async () => {
    const refusal = await update([], []).catch((e) => e);
    expect(refusal).toBeInstanceOf(GenerationManifestMissingError);
    expect(refusal).toMatchObject({
      code: 'generation_manifest_missing',
      projectRepositoryId: app.repositoryId,
    });
    expect(await rows()).toEqual([]);
  });

  it('does not reach another workspace’s manifest', async () => {
    await seed();
    await expect(
      generationManifestService.updateManifestInPlace({
        workspaceId: (await makeChangeApp('OTH', { manifest: false })).workspaceId,
        projectRepositoryId: app.repositoryId,
        entities: [],
        screens: [],
      }),
    ).rejects.toBeInstanceOf(GenerationManifestMissingError);
    expect((await rows())[0]).toMatchObject(standing);
  });
});
