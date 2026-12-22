import { describe, expect, it } from 'vitest';
import { parseDomainPlan, type DomainPlan } from '../../../src/generation/domainPlan.js';
import {
  renderDomainPlanWrites,
  screenPagePath,
  type CurrentFiles,
  type GeneratedMessages,
} from '../../../src/generation/write/domainPlanFiles.js';
import { asText, validReply } from '../fixtures/domainReplies.js';

const plan = parseDomainPlan(asText(validReply), 'internal_tool');
const NOW = new Date('2026-12-22T10:20:30.000Z');
const current: CurrentFiles = {
  domainSchema: '// EXTENSION POINT\n',
  enMessages: '{\n  "common": {\n    "a": "A"\n  }\n}\n',
  zhMessages: '{\n    "common": {\n        "a": "甲"\n    }\n}\n',
  migrationNames: ['20260101000000_init', '20261222235959_other'],
  reservedNames: ['User', 'user'],
};
const messages: GeneratedMessages = {
  en: { 'domain.loans.title': 'Loans' },
  zh: { 'domain.loans.title': '借出' },
};
const render = (p: DomainPlan = plan, c: CurrentFiles = current, m = messages) =>
  renderDomainPlanWrites({
    plan: p,
    generatedFiles: [{ path: 'features/x.ts', content: 'x' }],
    messages: m,
    current: c,
    now: NOW,
  });
const refusal = (p: DomainPlan, c: CurrentFiles = current) => {
  try {
    render(p, c);
  } catch (error) {
    return error as { code: string; reason: string };
  }
  throw new Error('expected a failure');
};
const withEntities = (
  mutate: (e: DomainPlan['entities']) => DomainPlan['entities'],
): DomainPlan => ({
  ...plan,
  entities: mutate(structuredClone(plan.entities)),
});

describe('renderDomainPlanWrites', () => {
  const out = render();
  const byPath = (path: string) => out.writes.find((w) => w.path === path)?.content ?? '';

  it('appends the models to the domain schema, keeping what was there', () => {
    const schema = byPath('prisma/schema/domain.prisma');
    expect(schema.startsWith('// EXTENSION POINT\n')).toBe(true);
    expect(schema).toContain('model EquipmentItem {');
    expect(schema).toContain('userId    String   @map("user_id")');
    expect(schema).toContain('serialNumber String? @map("serial_number")');
    expect(schema).toContain(
      '@relation("LoanItem", fields: [itemId], references: [id], onDelete: Cascade)',
    );
    expect(schema).toContain('loanItemList Loan[] @relation("LoanItem")');
    expect(schema).toContain('@@map("equipment_item")');
    expect(schema).toContain('@@index([itemId])');
  });

  it('renders ONE new migration after the latest existing one', () => {
    const migration = out.writes.find((w) => w.path.endsWith('/migration.sql'));
    expect(migration?.path).toBe(
      'prisma/migrations/20261223000000_add_domain_models/migration.sql',
    );
    expect(migration?.content).toContain('CREATE TABLE "equipment_item"');
    expect(migration?.content).toContain('"due_on" TIMESTAMP(3) NOT NULL');
    expect(migration?.content).toContain(
      'FOREIGN KEY ("item_id") REFERENCES "equipment_item"("id") ON DELETE CASCADE',
    );
    expect(migration?.content).toContain('CREATE INDEX "loan_user_id_idx"');
  });

  it('stamps the migration with the clock when it is later than every existing one', () => {
    const later = render(plan, { ...current, migrationNames: [] });
    expect(
      later.writes.some(
        (w) => w.path === 'prisma/migrations/20261222102030_add_domain_models/migration.sql',
      ),
    ).toBe(true);
  });

  it('uses SET NULL for an optional relation', () => {
    const optional = withEntities((entities) => {
      const field = entities[1]!.fields[0]!;
      field.required = false;
      return entities;
    });
    const rendered = render(optional);
    expect(rendered.writes.find((w) => w.path.endsWith('migration.sql'))?.content).toContain(
      'ON DELETE SET NULL',
    );
    expect(rendered.writes[0]?.content).toContain('EquipmentItem? @relation');
  });

  it('includes the generated files and merges nested domain keys keeping each indent', () => {
    expect(byPath('features/x.ts')).toBe('x');
    expect(JSON.parse(byPath('messages/en.json'))).toEqual({
      common: { a: 'A' },
      domain: { loans: { title: 'Loans' } },
    });
    expect(byPath('messages/zh.json')).toContain('\n        "a": "甲"');
    expect(byPath('messages/zh.json')).toContain('"title": "借出"');
  });

  it('returns an entry per entity and per screen, with file path and id', () => {
    expect(out.entities).toEqual([
      {
        name: 'Equipment Item',
        filePath: 'prisma/schema/domain.prisma',
        id: 'entity-equipment-item',
      },
      { name: 'Loan', filePath: 'prisma/schema/domain.prisma', id: 'entity-loan' },
    ]);
    expect(out.screens[0]).toEqual({
      name: 'Equipment List',
      filePath: screenPagePath(plan.screens[0]!),
      id: 'screen-equipment-list',
    });
    expect(out.screens).toHaveLength(2);
  });

  it('refuses a message key that already exists, and a key under an existing text', () => {
    expect(() =>
      render(plan, current, { en: { 'common.a': 'x' }, zh: { 'common.a': 'y' } }),
    ).toThrowError(/already exists in messages\/en.json/);
    expect(() =>
      render(plan, current, { en: { 'common.a.b': 'x' }, zh: { 'common.a.b': 'y' } }),
    ).toThrowError(/already exists/);
  });

  it('refuses a catalogue that is not JSON', () => {
    expect(() => render(plan, { ...current, enMessages: '{nope' })).toThrowError(/not valid JSON/);
  });

  it('defaults the indent to two spaces for a one-line catalogue', () => {
    const one = render(plan, { ...current, enMessages: '{}' });
    expect(one.writes.find((w) => w.path === 'messages/en.json')?.content).toContain(
      '\n  "domain"',
    );
  });

  it('refuses a name that collides with an existing model or table', () => {
    expect(refusal(plan, { ...current, reservedNames: ['loan'] }).code).toBe('plan_unrenderable');
    expect(refusal(plan, { ...current, reservedNames: ['EquipmentItem'] }).reason).toMatch(
      /collide/,
    );
  });

  it('refuses a field that cannot be named, or that repeats a column', () => {
    const reserved = withEntities((e) => {
      e[0]!.fields[0]!.name = 'created at';
      return e;
    });
    expect(refusal(reserved).code).toBe('plan_unrenderable');
    const empty = withEntities((e) => {
      e[0]!.fields[0]!.name = '!!!';
      return e;
    });
    expect(refusal(empty).code).toBe('plan_unrenderable');
    const twice = withEntities((e) => {
      e[0]!.fields[1]!.name = 'Name';
      return e;
    });
    expect(refusal(twice).reason).toMatch(/share the column/);
  });

  it('prefixes a column that would start with a digit', () => {
    const digit = withEntities((e) => {
      e[0]!.fields[0]!.name = '2fa code';
      return e;
    });
    expect(render(digit).writes[0]?.content).toContain('f2faCode String');
  });

  it('refuses a relation to an unknown entity', () => {
    const dangling = withEntities((e) => {
      e[1]!.fields[0]!.relatedEntityId = 'entity-ghost';
      return e;
    });
    expect(refusal(dangling).reason).toMatch(/unknown entity/);
  });
});
