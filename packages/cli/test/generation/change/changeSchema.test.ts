// What a change does to the fields an entity ALREADY has: nothing stored is lost, and no
// column that stays may refuse a row the changed app writes.
import { describe, expect, it } from 'vitest';
import { reconciled } from './fixtures/builtApp.js';
import { builtCurrent, builtManifest, CHANGED_AT } from './fixtures/builtApp.js';
import {
  RETIRED_MARK,
  renderSchemaChange,
  retiredFields,
} from '../../../src/generation/change/changeSchema.js';
import type { CurrentFiles } from '../../../src/generation/write/domainPlanFiles.js';

type Field = { name: string; kind: string; required: boolean; relation?: string };
type Mutate = Parameters<typeof reconciled>[0];
const ITEM = 0;
const LOAN = 1;

const change = (mutate: Mutate, current: CurrentFiles = builtCurrent) =>
  renderSchemaChange(reconciled(mutate), current, CHANGED_AT);
const fieldsOf = (reply: Parameters<Mutate>[0], entity: number) =>
  reply.entities[entity]!.fields as Field[];
const sqlOf = (out: ReturnType<typeof change>) => out.writes[1]?.content ?? '';
const after = (out: ReturnType<typeof change>): CurrentFiles => ({
  ...builtCurrent,
  domainSchema: out.schema,
});

describe('a field the change takes away', () => {
  it('keeps a required column and its values, and stops requiring it', () => {
    const out = change((reply) => void fieldsOf(reply, ITEM).shift());
    expect(out.schema).toContain('  name String? @map("name")');
    expect(sqlOf(out)).toBe(
      '-- AlterTable\nALTER TABLE "equipment_item" ALTER COLUMN "name" DROP NOT NULL;\n',
    );
    expect(out.retired).toEqual([{ entity: 'Equipment Item', field: 'name' }]);
    expect(out.relaxed).toEqual([]);
  });

  it('leaves an optional column as it is, marks it, and writes no migration for a mark', () => {
    const out = change((reply) => void fieldsOf(reply, ITEM).pop());
    expect(out.schema).toBe(
      builtCurrent.domainSchema.replace('  notes String?', `${RETIRED_MARK}\n  notes String?`),
    );
    expect(out.writes).toEqual([{ path: 'prisma/schema/domain.prisma', content: out.schema }]);
    expect(out.retired).toEqual([{ entity: 'Equipment Item', field: 'notes' }]);
  });

  it('adds the new name of a renamed field beside the old column, which no longer blocks a write', () => {
    const out = change((reply) => {
      fieldsOf(reply, ITEM)[0]!.name = 'title';
    });
    expect(out.schema).toContain('  name String? @map("name")');
    expect(out.schema).toContain('  title String? @map("title")');
    expect(sqlOf(out)).toBe(
      '-- AlterTable\nALTER TABLE "equipment_item" ALTER COLUMN "name" DROP NOT NULL;\n\n' +
        '-- AlterTable\nALTER TABLE "equipment_item" ADD COLUMN "title" TEXT;\n',
    );
  });

  it('turns the cascade of a required relation into a cleared value', () => {
    const out = change((reply) => void fieldsOf(reply, LOAN).shift());
    expect(out.schema).toContain('  itemId String? @map("item_id")');
    expect(out.schema).toContain(
      '  item EquipmentItem? @relation("LoanItem", fields: [itemId], references: [id], onDelete: SetNull)',
    );
    expect(sqlOf(out)).toBe(
      [
        '-- DropForeignKey\nALTER TABLE "loan" DROP CONSTRAINT "loan_item_id_fkey";',
        '-- AlterTable\nALTER TABLE "loan" ALTER COLUMN "item_id" DROP NOT NULL;',
        '-- AddForeignKey\nALTER TABLE "loan" ADD CONSTRAINT "loan_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "equipment_item"("id") ON DELETE SET NULL ON UPDATE CASCADE;\n',
      ].join('\n\n'),
    );
  });

  it('takes the column up again when a later change asks for the field back', () => {
    const removed = change((reply) => void fieldsOf(reply, ITEM).shift());
    const back = change(() => undefined, after(removed));
    expect(back.writes).toHaveLength(1);
    expect(back.schema).not.toContain(RETIRED_MARK);
    expect(back.retired).toEqual([]);
    // Rows without a value may exist by now, so the field is not required again.
    expect(back.plan.entities[ITEM]!.fields[0]).toMatchObject({ name: 'name', required: false });
  });
});

describe('a field taken away, on every later change', () => {
  const entities = builtManifest.entities;
  const retired = (out: ReturnType<typeof change>) => retiredFields(out.schema, entities);

  it.each<[string, Mutate, string, string]>([
    ['a removed optional field', (reply) => void fieldsOf(reply, ITEM).pop(), 'notes', 'notes'],
    ['a removed required field', (reply) => void fieldsOf(reply, ITEM).shift(), 'name', 'name'],
    [
      'the old name of a renamed field',
      (reply) => {
        fieldsOf(reply, ITEM)[0]!.name = 'title';
      },
      'name',
      'name',
    ],
  ])('keeps %s marked and named through an unrelated change', (_name, away, scalar, field) => {
    const first = change(away);
    expect(retired(first)).toEqual([{ entity: 'Equipment Item', field }]);
    const second = change((reply) => {
      away(reply);
      fieldsOf(reply, ITEM).push({ name: 'due date', kind: 'date', required: false });
    }, after(first));
    expect(sqlOf(second)).toContain('ADD COLUMN "due_date"');
    expect(second.retired).toEqual([{ entity: 'Equipment Item', field: scalar }]);
    expect(retired(second)).toEqual([{ entity: 'Equipment Item', field }]);
    expect(second.schema.split(RETIRED_MARK)).toHaveLength(2);
    // The same domain again changes nothing, the mark included.
    const third = change((reply) => {
      away(reply);
      fieldsOf(reply, ITEM).push({ name: 'due date', kind: 'date', required: false });
    }, after(second));
    expect(third.writes).toEqual([]);
  });

  it('names a relation as the plan names it, and drops its mark with its column', () => {
    const noItem: Mutate = (reply) => void fieldsOf(reply, LOAN).shift();
    const first = change(noItem);
    expect(retired(first)).toEqual([{ entity: 'Loan', field: 'item' }]);
    const second = change((reply) => {
      noItem(reply);
      reply.entities.shift();
      for (const screen of reply.screens) screen.entities = ['Loan'];
    }, after(first));
    expect(sqlOf(second)).toContain('DROP COLUMN "item_id"');
    expect(second.schema).not.toContain(RETIRED_MARK);
  });

  it('names nothing for an app that lost no field, or an entity with no model', () => {
    expect(retiredFields(builtCurrent.domainSchema, entities)).toEqual([]);
    expect(retiredFields('', entities)).toEqual([]);
  });
});

describe('a field whose need changes', () => {
  it('stops requiring one made optional, and says its uses must allow no value', () => {
    const out = change((reply) => {
      fieldsOf(reply, LOAN)[1]!.required = false;
    });
    expect(sqlOf(out)).toBe(
      '-- AlterTable\nALTER TABLE "loan" ALTER COLUMN "borrower" DROP NOT NULL;\n',
    );
    expect(out.relaxed).toEqual([{ entity: 'Loan', field: 'borrower' }]);
    expect(out.retired).toEqual([]);
  });

  it('never requires a stored or an added field, and the plan says so', () => {
    const out = change((reply) => {
      fieldsOf(reply, ITEM)[1]!.required = true;
      fieldsOf(reply, ITEM).push({ name: 'phone', kind: 'string', required: true });
    });
    expect(sqlOf(out)).toBe(
      '-- AlterTable\nALTER TABLE "equipment_item" ADD COLUMN "phone" TEXT;\n',
    );
    expect(out.plan.entities[ITEM]!.fields.map((f) => [f.name, f.required])).toEqual([
      ['name', true],
      ['serial number', false],
      ['notes', false],
      ['phone', false],
    ]);
  });
});

describe('a field whose kind changes', () => {
  it.each([
    ['date', 'string', 2, 'dueOn String @map("due_on")', '"due_on" TYPE TEXT USING "due_on"::TEXT'],
    [
      'boolean',
      'text',
      3,
      'returned String @map("returned")',
      '"returned" TYPE TEXT USING "returned"::TEXT',
    ],
  ])('converts a %s to a %s', (_from, kind, index, line, statement) => {
    const out = change((reply) => {
      fieldsOf(reply, LOAN)[index]!.kind = kind;
    });
    expect(out.schema).toContain(line);
    expect(sqlOf(out)).toBe(`-- AlterTable\nALTER TABLE "loan" ALTER COLUMN ${statement};\n`);
  });

  it('converts a whole number to a decimal, and relaxes it in the same change', () => {
    const counted = change((reply) => {
      reply.entities.push({
        name: 'Count',
        fields: [{ name: 'size', kind: 'int', required: true }],
      });
    });
    const withCount = reconciled((reply) => {
      reply.entities.push({
        name: 'Count',
        fields: [{ name: 'size', kind: 'float', required: false }],
      });
    });
    const out = renderSchemaChange(
      { ...withCount, keptEntityIds: [...withCount.keptEntityIds, 'entity-count'] },
      after(counted),
      CHANGED_AT,
    );
    expect(out.schema).toContain('  size Float? @map("size")');
    expect(sqlOf(out)).toBe(
      '-- AlterTable\nALTER TABLE "count" ALTER COLUMN "size" TYPE DOUBLE PRECISION USING "size"::DOUBLE PRECISION;\n\n' +
        '-- AlterTable\nALTER TABLE "count" ALTER COLUMN "size" DROP NOT NULL;\n',
    );
  });

  it('reads a string and a text as one kind', () => {
    const out = change((reply) => {
      fieldsOf(reply, ITEM)[0]!.kind = 'text';
    });
    expect(out.writes).toEqual([]);
  });

  it.each<[string, Mutate]>([
    [
      'a text to a number',
      (reply) => {
        fieldsOf(reply, ITEM)[0]!.kind = 'int';
      },
    ],
    [
      'a relation to another entity',
      (reply) => {
        fieldsOf(reply, LOAN)[0]!.relation = 'Loan';
      },
    ],
    [
      'a relation to a text under its column name',
      (reply) => {
        fieldsOf(reply, LOAN)[0] = { name: 'item id', kind: 'string', required: true };
      },
    ],
    [
      'a relation to a text under its own name',
      (reply) => {
        fieldsOf(reply, LOAN)[0] = { name: 'item', kind: 'string', required: true };
      },
    ],
    [
      'a text to a relation under its own name',
      (reply) => {
        fieldsOf(reply, LOAN)[1] = {
          name: 'borrower',
          kind: 'relation',
          required: true,
          relation: 'Equipment Item',
        };
      },
    ],
  ])('refuses %s', (_name, mutate) => {
    expect(() => change(mutate)).toThrowError(
      expect.objectContaining({ code: 'plan_unrenderable' }),
    );
  });
});

describe('a relation whose entity is removed', () => {
  it('drops its column before a relation of the same name to a new entity takes the name', () => {
    const out = change((reply) => {
      reply.entities[ITEM] = {
        name: 'Tool',
        fields: [{ name: 'name', kind: 'string', required: true }],
      };
      fieldsOf(reply, LOAN)[0]!.relation = 'Tool';
      for (const screen of reply.screens) screen.entities = ['Loan'];
    });
    const sql = sqlOf(out);
    expect(sql.indexOf('DROP COLUMN "item_id"')).toBeLessThan(sql.indexOf('ADD COLUMN "item_id"'));
    expect(sql).toContain('DROP COLUMN "item_id"');
    expect(out.schema).toContain('  item Tool? @relation("LoanItem"');
    expect(out.plan.entities[LOAN]!.fields[0]).toMatchObject({ name: 'item', required: false });
  });
});
