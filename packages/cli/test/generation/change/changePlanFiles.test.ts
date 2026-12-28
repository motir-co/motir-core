import { describe, expect, it } from 'vitest';
import { renderChangeWrites } from '../../../src/generation/change/changePlanFiles.js';
import {
  CHANGE_MIGRATION_NAME,
  renderSchemaChange,
} from '../../../src/generation/change/changeSchema.js';
import type { ReconciledChange } from '../../../src/generation/change/changePlan.js';
import {
  DOMAIN_SCHEMA_PATH,
  type CurrentFiles,
  type FileWrite,
  type GeneratedMessages,
} from '../../../src/generation/write/domainPlanFiles.js';
import {
  builtCurrent,
  builtManifest,
  builtSchema,
  CHANGED_AT,
  reconciled,
} from './fixtures/builtApp.js';

const MIGRATION = `prisma/migrations/20261227080910_${CHANGE_MIGRATION_NAME}/migration.sql`;
const NONE: GeneratedMessages = { en: {}, zh: {} };
const render = (
  change: ReconciledChange,
  options: { files?: FileWrite[]; messages?: GeneratedMessages; current?: CurrentFiles } = {},
) =>
  renderChangeWrites({
    change,
    generatedFiles: options.files ?? [],
    messages: options.messages ?? NONE,
    current: options.current ?? builtCurrent,
    schemaChange: renderSchemaChange(change, options.current ?? builtCurrent, CHANGED_AT),
  });
const content = (out: ReturnType<typeof render>, path: string): string =>
  out.schemaWrites.find((write) => write.path === path)?.content ?? '';
const block = (schema: string, model: string): string =>
  new RegExp(`model ${model} \\{[\\s\\S]*?\\n\\}`).exec(schema)?.[0] ?? '';

describe('a change that leaves the schema alone', () => {
  it('writes no schema and no migration, and reports every entry with its stored id', () => {
    const out = render(reconciled(() => undefined));
    expect(out.schemaWrites).toEqual([]);
    expect(out.deletions).toEqual([]);
    expect(out.entities).toEqual(builtManifest.entities);
    expect(out.screens).toEqual(builtManifest.screens);
  });

  it('keeps the model, the table and the page of a renamed entity and a renamed screen', () => {
    const out = render(
      reconciled((reply) => {
        reply.entities[1]!.name = 'Lending';
        reply.entities[1]!.manifestId = 'entity-loan';
        reply.screens[1]!.name = 'Lendings';
        reply.screens[1]!.manifestId = 'screen-loans';
        reply.screens[1]!.entities = ['Lending', 'Equipment Item'];
        for (const action of reply.actions) action.entity = 'Lending';
      }),
    );
    expect(out.schemaWrites).toEqual([]);
    expect(out.entities[1]).toEqual({
      id: 'entity-loan',
      name: 'Lending',
      filePath: DOMAIN_SCHEMA_PATH,
    });
    expect(out.screens[1]).toEqual({
      id: 'screen-loans',
      name: 'Lendings',
      filePath: 'app/(authed)/(domain)/loans/page.tsx',
    });
  });

  it('does not drop a field the reply leaves out of an entity it keeps', () => {
    const out = render(
      reconciled((reply) => {
        (reply.entities[0]!.fields as unknown[]).pop();
      }),
    );
    // The mark that the field left is the one thing written, and it runs no migration.
    expect(out.schemaWrites.map((write) => write.path)).toEqual([DOMAIN_SCHEMA_PATH]);
    expect(out.schemaWrites[0]!.content).toContain('  notes String? @map("notes")');
  });
});

describe('a change that adds to the schema', () => {
  const out = render(
    reconciled((reply) => {
      (reply.entities[1]!.fields as unknown[]).push({ name: 'fee', kind: 'int', required: true });
      (reply.entities[0]!.fields as unknown[]).push({
        name: 'owner',
        kind: 'relation',
        required: true,
        relation: 'Person',
      });
      reply.entities.push({
        name: 'Person',
        fields: [
          { name: 'full name', kind: 'string', required: true },
          { name: 'favourite', kind: 'relation', required: false, relation: 'Equipment Item' },
        ],
      });
      reply.screens.push({ name: 'People', destination: 'People', entities: ['Person'] });
    }),
  );
  const schema = content(out, DOMAIN_SCHEMA_PATH);
  const sql = content(out, MIGRATION);

  it('writes exactly the schema and ONE new migration', () => {
    expect(out.schemaWrites.map((write) => write.path)).toEqual([DOMAIN_SCHEMA_PATH, MIGRATION]);
  });

  it('adds a field to its own entity block, above the timestamps, and nullable', () => {
    const loan = block(schema, 'Loan');
    expect(loan).toContain('  fee Int? @map("fee")\n  createdAt');
    expect(sql).toContain('ALTER TABLE "loan" ADD COLUMN "fee" INTEGER;');
    expect(sql).not.toMatch(/ADD COLUMN "fee" INTEGER NOT NULL/);
  });

  it('adds a relation to a kept entity with its index and its other side on the new model', () => {
    const item = block(schema, 'EquipmentItem');
    expect(item).toContain('  ownerId String? @map("owner_id")');
    expect(item).toContain('owner Person? @relation("EquipmentItemOwner"');
    expect(item).toContain('  @@index([ownerId])\n  @@map("equipment_item")');
    expect(block(schema, 'Person')).toContain(
      'equipmentItemOwnerList EquipmentItem[] @relation("EquipmentItemOwner")',
    );
    expect(sql).toContain('ALTER TABLE "equipment_item" ADD COLUMN "owner_id" TEXT;');
    expect(sql).toContain(
      'CREATE INDEX "equipment_item_owner_id_idx" ON "equipment_item"("owner_id");',
    );
    expect(sql).toContain('ADD CONSTRAINT "equipment_item_owner_id_fkey"');
  });

  it("appends a new entity's block and puts its relation's other side into the kept block", () => {
    expect(schema.indexOf('model Person {')).toBeGreaterThan(schema.indexOf('model Loan {'));
    expect(block(schema, 'EquipmentItem')).toContain(
      'personFavouriteList Person[] @relation("PersonFavourite")',
    );
    expect(sql).toContain('CREATE TABLE "person" (');
    expect(sql).toContain('ADD CONSTRAINT "person_favourite_id_fkey"');
  });

  it('leaves every line the first build wrote where it was', () => {
    for (const line of builtSchema.split('\n')) expect(schema).toContain(line);
    expect(schema.startsWith('// EXTENSION POINT — domain models go here.\n\nmodel ')).toBe(true);
  });

  it('orders the migration: create, alter, foreign keys', () => {
    expect(sql.indexOf('CREATE TABLE')).toBeLessThan(sql.indexOf('ADD COLUMN'));
    expect(sql.indexOf('ADD COLUMN "fee"')).toBeLessThan(sql.indexOf('AddForeignKey'));
    expect(sql.endsWith(';\n')).toBe(true);
  });

  it('reports the new entity and the new screen beside the kept ones', () => {
    expect(out.entities.map((entity) => entity.id)).toEqual([
      'entity-equipment-item',
      'entity-loan',
      'entity-person',
    ]);
    expect(out.screens.at(-1)).toEqual({
      id: 'screen-people',
      name: 'People',
      filePath: 'app/(authed)/(domain)/people/page.tsx',
    });
  });

  it('numbers the migration after one the copy already has for that second', () => {
    const again = render(
      reconciled((reply) => {
        (reply.entities[1]!.fields as unknown[]).push({
          name: 'fee',
          kind: 'int',
          required: false,
        });
      }),
      {
        current: {
          ...builtCurrent,
          migrationNames: [...builtCurrent.migrationNames, '20261227080910_other'],
        },
      },
    );
    expect(again.schemaWrites[1]!.path).toBe(
      `prisma/migrations/20261227080911_${CHANGE_MIGRATION_NAME}/migration.sql`,
    );
  });

  it('refuses a new entity whose model name the copy already uses', () => {
    expect(() =>
      render(
        reconciled((reply) => {
          reply.entities.push({
            name: 'User',
            fields: [{ name: 'name', kind: 'string', required: true }],
          });
        }),
      ),
    ).toThrow(/User/);
  });

  it('refuses a kept entity that has no model in the schema to change', () => {
    expect(() =>
      render(
        reconciled(() => undefined),
        { current: { ...builtCurrent, domainSchema: '// EXTENSION POINT\n' } },
      ),
    ).toThrowError(expect.objectContaining({ code: 'plan_unrenderable' }));
  });

  it('writes a first model into a schema that has none yet', () => {
    const empty = render(
      reconciled(
        (reply) => {
          reply.entities.splice(0, 2, {
            name: 'Note',
            fields: [{ name: 'body', kind: 'text', required: true }],
          });
          reply.screens.splice(0, 2, { name: 'Notes', destination: 'Notes', entities: ['Note'] });
          reply.actions.splice(0, 2);
        },
        { hostingUseCase: null, entities: [], screens: [] },
      ),
      { current: { ...builtCurrent, domainSchema: '// EXTENSION POINT\n' } },
    );
    expect(content(empty, DOMAIN_SCHEMA_PATH)).toMatch(/^\/\/ EXTENSION POINT\n\nmodel Note \{/);
  });
});

describe('a change that removes from the schema', () => {
  const out = render(
    reconciled((reply) => {
      reply.entities.shift();
      (reply.entities[0]!.fields as unknown[]).shift();
      reply.screens.shift();
      reply.screens[0]!.entities = ['Loan'];
    }),
  );
  const schema = content(out, DOMAIN_SCHEMA_PATH);
  const sql = content(out, MIGRATION);

  it("takes the removed entity's block out and every use of it in a block that stays", () => {
    expect(schema).not.toContain('model EquipmentItem');
    expect(schema).not.toContain('EquipmentItem');
    expect(schema).not.toContain('itemId');
    expect(block(schema, 'Loan')).toContain('borrower String @map("borrower")');
  });

  it('drops the column and then the table, in that order', () => {
    expect(sql).toBe(
      '-- AlterTable\nALTER TABLE "loan" DROP COLUMN "item_id";\n\n-- DropTable\nDROP TABLE "equipment_item" CASCADE;\n',
    );
  });

  it("deletes the removed screen's page and reports only what stays", () => {
    expect(out.deletions).toEqual(['app/(authed)/(domain)/equipment-list/page.tsx']);
    expect(out.entities.map((entity) => entity.id)).toEqual(['entity-loan']);
    expect(out.screens.map((screen) => screen.id)).toEqual(['screen-loans']);
  });

  it("takes the list side out when the removed entity is the relation's owner", () => {
    const reversed = render(
      reconciled((reply) => {
        reply.entities.pop();
        reply.screens.pop();
        reply.actions.splice(0, 2);
      }),
    );
    const left = content(reversed, DOMAIN_SCHEMA_PATH);
    expect(left).not.toContain('loanItemList');
    expect(content(reversed, MIGRATION)).toBe('-- DropTable\nDROP TABLE "loan" CASCADE;\n');
  });

  it('leaves only the preamble when the last entity goes', () => {
    const change = reconciled(() => undefined);
    const emptied = render({
      ...change,
      plan: { ...change.plan, entities: [], screens: [], actions: [] },
      keptEntityIds: [],
      keptScreenIds: [],
      removedEntities: builtManifest.entities,
      removedScreens: [],
    });
    expect(content(emptied, DOMAIN_SCHEMA_PATH)).toBe(
      '// EXTENSION POINT — domain models go here.\n',
    );
  });

  it('ignores a removed entity whose model the schema does not hold', () => {
    const change = reconciled(() => undefined);
    const out2 = render({
      ...change,
      removedEntities: [{ id: 'entity-ghost', name: 'Ghost', filePath: DOMAIN_SCHEMA_PATH }],
    });
    expect(out2.schemaWrites).toEqual([]);
  });

  it("keeps a removed screen's page that the change writes again or another screen still uses", () => {
    const change = reconciled(() => undefined);
    const page = 'app/(authed)/(domain)/old/page.tsx';
    const removed = {
      ...change,
      removedScreens: [
        { id: 'screen-old', name: 'Old', filePath: page },
        { id: 'screen-x', name: 'X', filePath: 'app/(authed)/(domain)/loans/page.tsx' },
      ],
    };
    expect(render(removed).deletions).toEqual([page]);
    expect(render(removed, { files: [{ path: page, content: 'x' }] }).deletions).toEqual([]);
  });
});

describe('the files and the message keys of a change', () => {
  const change = reconciled(() => undefined);

  it('splits the generated files into screens and everything else', () => {
    const out = render(change, {
      files: [
        { path: 'app/(authed)/(domain)/loans/page.tsx', content: 'a' },
        { path: 'features/loans/actions.ts', content: 'b' },
      ],
    });
    expect(out.screenWrites.map((write) => write.path)).toEqual([
      'app/(authed)/(domain)/loans/page.tsx',
    ]);
    expect(out.logicWrites.map((write) => write.path)).toEqual(['features/loans/actions.ts']);
  });

  it('adds message keys to both catalogues and leaves the catalogues alone when there are none', () => {
    const out = render(change, {
      messages: { en: { 'domain.people.title': 'People' }, zh: { 'domain.people.title': '人员' } },
    });
    expect(out.logicWrites.map((write) => write.path)).toEqual([
      'messages/en.json',
      'messages/zh.json',
    ]);
    const en = JSON.parse(out.logicWrites[0]!.content) as { domain: Record<string, unknown> };
    expect(JSON.stringify(en.domain)).toContain('People');
    expect(JSON.stringify(en.domain)).toContain('Loans');
    expect(render(change).logicWrites).toEqual([]);
  });

  it('refuses a key the app already has', () => {
    expect(() =>
      render(change, {
        messages: { en: { 'domain.loans.title': 'x' }, zh: { 'domain.loans.title': 'y' } },
      }),
    ).toThrowError(expect.objectContaining({ code: 'domain_key_exists' }));
  });
});
