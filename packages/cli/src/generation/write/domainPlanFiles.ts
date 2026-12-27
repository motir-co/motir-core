// The pure renderer of the write step (MOTIR-13153): the typed domain plan, the
// model's validated files and the copy's current file contents go in; the
// ordered list of proposed writes and the entity and screen entries come out.
// No I/O, no git, no model call.
//
// What it renders itself: the entity models appended to the domain schema, a NEW
// migration that creates their tables, one path per screen, and the two message
// catalogues with the new domain keys merged. What the model writes — screens,
// routes, feature modules — reaches it as an argument.

import type { DomainEntity, DomainField, DomainPlan, DomainScreen } from '../domainPlan.js';
import { GenerationWriteError } from './errors.js';

export const DOMAIN_SCHEMA_PATH = 'prisma/schema/domain.prisma';
export const MIGRATIONS_DIRECTORY = 'prisma/migrations';
export const EN_MESSAGES_PATH = 'messages/en.json';
export const ZH_MESSAGES_PATH = 'messages/zh.json';
const SCREEN_ROUTE_GROUP = 'app/(authed)/(domain)';

export interface FileWrite {
  path: string;
  content: string;
}

/** One entity or screen written: its name, the file it was written to and its stable id. */
export interface WrittenEntry {
  name: string;
  filePath: string;
  id: string;
}

export interface GeneratedMessages {
  en: Record<string, string>;
  zh: Record<string, string>;
}

export interface CurrentFiles {
  domainSchema: string;
  enMessages: string;
  zhMessages: string;
  /** Names of the migration directories already in the copy. */
  migrationNames: readonly string[];
  /** Model and table names the copy's other schema files already use. */
  reservedNames: readonly string[];
}

export interface RenderInput {
  plan: DomainPlan;
  generatedFiles: readonly FileWrite[];
  messages: GeneratedMessages;
  current: CurrentFiles;
  /** The migration's timestamp source; tests pin it. */
  now: Date;
}

export interface RenderedWrites {
  writes: FileWrite[];
  entities: WrittenEntry[];
  screens: WrittenEntry[];
}

const unrenderable = (reason: string): GenerationWriteError =>
  new GenerationWriteError('plan_unrenderable', reason);

function words(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== '');
}

const capitalise = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

export const pascal = (text: string): string => words(text).map(capitalise).join('');

export const camel = (text: string): string => {
  const value = pascal(text);
  return value.charAt(0).toLowerCase() + value.slice(1);
};

const snake = (text: string): string =>
  words(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2'))
    .map((word) => word.toLowerCase())
    .join('_');

/** The page path of a screen: its id's slug, under the domain route group. */
export function screenPagePath(screen: Pick<DomainScreen, 'id'>): string {
  return `${SCREEN_ROUTE_GROUP}/${screen.id.replace(/^screen-/, '')}/page.tsx`;
}

// ── The schema and the migration ────────────────────────────────────────────

const PRISMA_TYPES: Record<Exclude<DomainField['kind'], 'relation'>, [string, string]> = {
  string: ['String', 'TEXT'],
  text: ['String', 'TEXT'],
  int: ['Int', 'INTEGER'],
  float: ['Float', 'DOUBLE PRECISION'],
  boolean: ['Boolean', 'BOOLEAN'],
  date: ['DateTime', 'TIMESTAMP(3)'],
};

const RESERVED_FIELDS = new Set(['id', 'userId', 'createdAt', 'updatedAt']);

export interface ModelField {
  /** Scalar column name in the schema and the database. */
  scalar: string;
  column: string;
  prismaType: string;
  sqlType: string;
  required: boolean;
  /** The related entity, for a relation. */
  relation?: {
    field: DomainField;
    target: DomainEntity;
    relationName: string;
    relationField: string;
  };
}

export interface Model {
  entity: DomainEntity;
  name: string;
  table: string;
  fields: ModelField[];
}

function scalarName(field: DomainField): string {
  const base = camel(field.name);
  const name = field.kind === 'relation' ? `${base}Id` : base;
  if (base === '' || RESERVED_FIELDS.has(name) || RESERVED_FIELDS.has(base)) {
    throw unrenderable(`The field "${field.name}" cannot be given a column name.`);
  }
  return /^[0-9]/.test(name) ? `f${name}` : name;
}

/**
 * One entity as a model. `identity` names the model and table an entity ALREADY has in
 * the copy (a change keeps them, whatever the entity is called now); without it they
 * come from the entity's name.
 */
export function buildModel(
  entity: DomainEntity,
  entities: readonly DomainEntity[],
  identity?: { name: string; table: string },
): Model {
  const name = identity?.name ?? pascal(entity.name);
  const fields = entity.fields.map((field): ModelField => {
    const scalar = scalarName(field);
    const column = snake(scalar);
    if (field.kind !== 'relation') {
      const [prismaType, sqlType] = PRISMA_TYPES[field.kind];
      return { scalar, column, prismaType, sqlType, required: field.required };
    }
    const target = entities.find((candidate) => candidate.id === field.relatedEntityId);
    if (!target) throw unrenderable(`The field "${field.name}" points at an unknown entity.`);
    const relationField = camel(field.name);
    return {
      scalar,
      column,
      prismaType: 'String',
      sqlType: 'TEXT',
      required: field.required,
      relation: { field, target, relationName: `${name}${pascal(field.name)}`, relationField },
    };
  });
  const seen = new Set<string>();
  for (const field of fields) {
    if (seen.has(field.scalar)) {
      throw unrenderable(
        `The entity "${entity.name}" has two fields that share the column "${field.scalar}".`,
      );
    }
    seen.add(field.scalar);
  }
  return { entity, name, table: identity?.table ?? snake(name), fields };
}

/** The schema lines of one field: its scalar, and for a relation the relation line under it. */
export function renderFieldLines(field: ModelField, all: readonly Model[]): string[] {
  const type = `${field.prismaType}${field.required ? '' : '?'}`;
  const lines = [`  ${field.scalar} ${type} @map("${field.column}")`];
  if (field.relation) {
    const target = all.find((candidate) => candidate.entity.id === field.relation?.target.id);
    const onDelete = field.required ? 'Cascade' : 'SetNull';
    lines.push(
      `  ${field.relation.relationField} ${target?.name}${field.required ? '' : '?'} @relation("${field.relation.relationName}", fields: [${field.scalar}], references: [id], onDelete: ${onDelete})`,
    );
  }
  return lines;
}

/** The line a relation's TARGET model carries for the other side of `field`, a field of `owner`. */
export function renderBackRelationLine(owner: Model, field: ModelField): string {
  return `  ${camel(owner.name)}${pascal(field.relation?.field.name ?? '')}List ${owner.name}[] @relation("${field.relation?.relationName}")`;
}

export function renderModel(model: Model, all: readonly Model[]): string {
  const lines = [
    '  id        String   @id @default(cuid())',
    '  userId    String   @map("user_id")',
  ];
  for (const field of model.fields) lines.push(...renderFieldLines(field, all));
  for (const other of all) {
    for (const field of other.fields) {
      if (field.relation?.target.id === model.entity.id) {
        lines.push(renderBackRelationLine(other, field));
      }
    }
  }
  lines.push('  createdAt DateTime @default(now()) @map("created_at")');
  lines.push('  updatedAt DateTime @updatedAt @map("updated_at")', '');
  lines.push('  @@index([userId])');
  for (const field of model.fields) if (field.relation) lines.push(`  @@index([${field.scalar}])`);
  lines.push(`  @@map("${model.table}")`);
  return `model ${model.name} {\n${lines.join('\n')}\n}\n`;
}

export function renderTableSql(model: Model): string {
  const columns = [
    '    "id" TEXT NOT NULL',
    '    "user_id" TEXT NOT NULL',
    ...model.fields.map((f) => `    "${f.column}" ${f.sqlType}${f.required ? ' NOT NULL' : ''}`),
    '    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP',
    '    "updated_at" TIMESTAMP(3) NOT NULL',
    `    CONSTRAINT "${model.table}_pkey" PRIMARY KEY ("id")`,
  ];
  const statements = [
    `-- CreateTable\nCREATE TABLE "${model.table}" (\n${columns.join(',\n')}\n);`,
  ];
  statements.push(
    `-- CreateIndex\nCREATE INDEX "${model.table}_user_id_idx" ON "${model.table}"("user_id");`,
  );
  for (const field of model.fields) {
    if (field.relation) {
      statements.push(
        `-- CreateIndex\nCREATE INDEX "${model.table}_${field.column}_idx" ON "${model.table}"("${field.column}");`,
      );
    }
  }
  return statements.join('\n\n');
}

export function renderForeignKeys(model: Model, all: readonly Model[]): string[] {
  return model.fields.flatMap((field) => {
    if (!field.relation) return [];
    const target = all.find(
      (candidate) => candidate.entity.id === field.relation?.target.id,
    ) as Model;
    const onDelete = field.required ? 'CASCADE' : 'SET NULL';
    return [
      `-- AddForeignKey\nALTER TABLE "${model.table}" ADD CONSTRAINT "${model.table}_${field.column}_fkey" FOREIGN KEY ("${field.column}") REFERENCES "${target.table}"("id") ON DELETE ${onDelete} ON UPDATE CASCADE;`,
    ];
  });
}

export function assertNoCollision(models: readonly Model[], reserved: readonly string[]): void {
  const taken = new Set(reserved.map((name) => name.toLowerCase()));
  for (const model of models) {
    for (const name of [model.name, model.table]) {
      if (taken.has(name.toLowerCase())) {
        throw unrenderable(
          `The entity "${model.entity.name}" would collide with the existing "${name}".`,
        );
      }
    }
  }
}

const stampOf = (date: Date): string => date.toISOString().replace(/\D/g, '').slice(0, 14);

function dateOf(stamp: string): Date {
  const [, y, mo, d, h, mi, s] = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(
    stamp,
  ) as string[];
  return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
}

/** The new migration's directory: stamped by the clock, and always after the latest existing one. */
export function migrationDirectory(
  current: Pick<CurrentFiles, 'migrationNames'>,
  now: Date,
  name = 'add_domain_models',
): string {
  const stamp = stampOf(now);
  const latest = [...current.migrationNames]
    .map((name) => name.slice(0, 14))
    .sort()
    .pop();
  const unique =
    latest !== undefined && latest >= stamp
      ? stampOf(new Date(dateOf(latest).getTime() + 1000))
      : stamp;
  return `${MIGRATIONS_DIRECTORY}/${unique}_${name}`;
}

function renderSchema(plan: DomainPlan, current: CurrentFiles, now: Date): FileWrite[] {
  const models = plan.entities.map((entity) => buildModel(entity, plan.entities));
  assertNoCollision(models, current.reservedNames);
  const schema = `${current.domainSchema.replace(/\s*$/, '\n')}\n${models.map((m) => renderModel(m, models)).join('\n')}`;
  const sql = [
    ...models.map(renderTableSql),
    ...models.flatMap((m) => renderForeignKeys(m, models)),
  ];
  return [
    { path: DOMAIN_SCHEMA_PATH, content: schema },
    { path: `${migrationDirectory(current, now)}/migration.sql`, content: `${sql.join('\n\n')}\n` },
  ];
}

// ── The message catalogues ──────────────────────────────────────────────────

function indentOf(text: string): string | number {
  return /^\n?\{\n([ \t]+)"/.exec(text)?.[1] ?? 2;
}

type Tree = { [key: string]: string | Tree };

function setKey(tree: Tree, key: string, value: string, catalogue: string): void {
  const parts = key.split('.');
  let node = tree;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (next === undefined) node[part] = {};
    else if (typeof next === 'string') throw exists(key, catalogue);
    node = node[part] as Tree;
  }
  const leaf = parts[parts.length - 1] as string;
  if (leaf in node) throw exists(key, catalogue);
  node[leaf] = value;
}

const exists = (key: string, catalogue: string): GenerationWriteError =>
  new GenerationWriteError(
    'domain_key_exists',
    `The message key "${key}" already exists in ${catalogue}.`,
  );

/** Add `keys` to a catalogue's text. Add-only: a key the catalogue already holds is refused. */
export function mergeCatalogue(text: string, keys: Record<string, string>, path: string): string {
  let tree: Tree;
  try {
    tree = JSON.parse(text) as Tree;
  } catch (cause) {
    throw new GenerationWriteError('repository_unreadable', `${path} is not valid JSON.`, {
      cause,
    });
  }
  for (const [key, value] of Object.entries(keys)) setKey(tree, key, value, path);
  return `${JSON.stringify(tree, null, indentOf(text))}\n`;
}

// ── The renderer ────────────────────────────────────────────────────────────

export function renderDomainPlanWrites(input: RenderInput): RenderedWrites {
  const { plan, generatedFiles, messages, current, now } = input;
  const schemaWrites = renderSchema(plan, current, now);
  const writes: FileWrite[] = [
    ...schemaWrites,
    ...generatedFiles,
    {
      path: EN_MESSAGES_PATH,
      content: mergeCatalogue(current.enMessages, messages.en, EN_MESSAGES_PATH),
    },
    {
      path: ZH_MESSAGES_PATH,
      content: mergeCatalogue(current.zhMessages, messages.zh, ZH_MESSAGES_PATH),
    },
  ];
  return {
    writes,
    entities: plan.entities.map((entity) => ({
      name: entity.name,
      filePath: DOMAIN_SCHEMA_PATH,
      id: entity.id,
    })),
    screens: plan.screens.map((screen) => ({
      name: screen.name,
      filePath: screenPagePath(screen),
      id: screen.id,
    })),
  };
}
