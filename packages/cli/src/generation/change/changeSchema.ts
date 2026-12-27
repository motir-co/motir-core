// The schema half of a change (MOTIR-13581): the resulting domain is compared with the
// checkout's schema, and the edited schema with ONE new migration comes out. Pure: no I/O,
// no git, no model call.
//
// ⚠️ THE SCHEMA IS A DIFF AGAINST THE CHECKOUT, NEVER A REWRITE. A new entity's model
// block is appended, a field an existing entity gained goes into that entity's own block,
// a removed entity's block is taken out, and ONE NEW migration carries the statements for
// exactly that difference. An existing migration is never touched: the app's data depends
// on it.
//
// ⚠️ NO CHANGE LOSES A STORED VALUE, AND NO KEPT COLUMN MAY BLOCK A WRITE. A field the
// result leaves out keeps its column, and the column stops being required: the app no
// longer writes it. A field the result makes optional stops being required too. A field
// is never MADE required, because rows that hold no value may exist. A field changes kind
// only where every stored value has a form in the new one; any other new kind is refused
// before anything is written. So the schema can hold a field more loosely than the plan
// asked, and `plan` and `schema` of the answer say how it really is: they, not the
// reconciled plan, are what the code of the change is written against.
//
// ⚠️ A FIELD THE APP NO LONGER HAS IS MARKED IN THE SCHEMA. Its column stays and looks like
// any optional field, and the stored manifest holds no fields, so the line above it is the
// only record that it left. Every later change reads the mark; the mark goes when a change
// asks for the field back.
//
// The blocks it edits were all written by the first build's renderer or by this one —
// the model may not write a schema path — so their lines have one known shape. The model
// blocks and the table SQL come from the first build's own helpers.

import type { DomainEntity, DomainPlan } from '../domainPlan.js';
import {
  DOMAIN_SCHEMA_PATH,
  assertNoCollision,
  buildModel,
  migrationDirectory,
  renderBackRelationLine,
  renderFieldLines,
  renderForeignKeys,
  renderModel,
  renderTableSql,
  type CurrentFiles,
  type FileWrite,
  type Model,
  type ModelField,
} from '../write/domainPlanFiles.js';
import { GenerationWriteError } from '../write/errors.js';
import type { ReconciledChange } from './changePlan.js';

export const CHANGE_MIGRATION_NAME = 'change_domain_models';

/** A field of an entity that stays, named for the model that writes the change's code. */
export interface LooseField {
  entity: string;
  field: string;
}

export interface SchemaChange {
  /**
   * The schema and its one new migration. The schema alone when only a mark changed, and
   * empty when the change leaves the schema alone.
   */
  writes: FileWrite[];
  /** The schema's text after the change. */
  schema: string;
  /** The resulting domain, each field required only where the schema really requires it. */
  plan: DomainPlan;
  /** Fields the app no longer has, whose columns stay. */
  retired: LooseField[];
  /** Fields that were required and may now be empty. */
  relaxed: LooseField[];
}

const unrenderable = (reason: string): GenerationWriteError =>
  new GenerationWriteError('plan_unrenderable', reason);

// ── The schema as it stands ─────────────────────────────────────────────────

interface Block {
  name: string;
  table: string;
  lines: string[];
}

const BLOCK = /^model\s+(\w+)\s*\{[^\n]*\n([\s\S]*?)^\}[^\n]*\n?/gm;

/** The schema text split into the text before the first model and its model blocks. */
function readBlocks(schema: string): { preamble: string; blocks: Block[] } {
  const blocks: Block[] = [];
  let preamble: string | null = null;
  for (const match of schema.matchAll(BLOCK)) {
    if (preamble === null) preamble = schema.slice(0, match.index);
    const name = match[1] as string;
    const lines = (match[2] as string).replace(/\n$/, '').split('\n');
    const table = /@@map\("([^"]+)"\)/.exec(match[2] as string)?.[1];
    blocks.push({ name, table: table ?? name, lines });
  }
  return { preamble: (preamble ?? schema).replace(/\s*$/, ''), blocks };
}

const renderBlock = (block: Block): string =>
  `model ${block.name} {\n${block.lines.join('\n')}\n}\n`;

/** The model an entity already has: the one its stable id was derived with. */
function blockOf(entityId: string, blocks: readonly Block[]): Block | undefined {
  const key = entityId.replace(/^entity-/, '').replace(/-/g, '');
  return blocks.find((block) => block.name.toLowerCase() === key);
}

/** The names a block already declares: columns, relations and the lists of other sides. */
function declaredNames(block: Block): Set<string> {
  const names = block.lines
    .filter((line) => !line.trimStart().startsWith('@@'))
    .map((line) => /^\s+(\w+)\s+\S+/.exec(line)?.[1]);
  return new Set(names.filter((name) => name !== undefined));
}

/** The line above a column the app no longer uses. */
export const RETIRED_MARK =
  '  /// Retired: no longer a field of the app. The column only keeps its old values.';

/** Where the line that declares `scalar` is, or -1. */
const columnAt = (block: Block, scalar: string): number =>
  block.lines.findIndex((line) => STORED_COLUMN.exec(line)?.[1] === scalar);

/** Put the retired mark above a column, or take it away. Answers whether the block changed. */
function markRetired(block: Block, scalar: string, retired: boolean): boolean {
  const at = columnAt(block, scalar);
  const marked = block.lines[at - 1] === RETIRED_MARK;
  if (at === -1 || marked === retired) return false;
  if (retired) block.lines.splice(at, 0, RETIRED_MARK);
  else block.lines.splice(at - 1, 1);
  return true;
}

/**
 * The fields earlier changes took out of the app, by the name each entity has now. A
 * relation is named as the plan names one, not by the column under it.
 */
export function retiredFields(
  schema: string,
  entities: readonly { id: string; name: string }[],
): LooseField[] {
  const { blocks } = readBlocks(schema);
  return entities.flatMap((entity) => {
    const block = blockOf(entity.id, blocks);
    if (!block) return [];
    return storedFields(block)
      .filter((field) => block.lines[columnAt(block, field.scalar) - 1] === RETIRED_MARK)
      .map((field) => ({ entity: entity.name, field: field.relationField ?? field.scalar }));
  });
}

/** A field a block holds, as the generated lines spell it. */
interface StoredField {
  scalar: string;
  column: string;
  prismaType: string;
  required: boolean;
  /** The model a relation's column points at. */
  target?: string;
  /** The name that relation is declared under. */
  relationField?: string;
}

const STORED_COLUMN = /^\s+(\w+)\s+(\w+)(\?)?\s+@map\("([^"]+)"\)/;
const STORED_RELATION = /^\s+(\w+)\s+(\w+)\??\s+@relation\([^)]*fields: \[(\w+)\]/;

/** The domain fields of a block. The owner, the id and the timestamps are never one. */
function storedFields(block: Block): StoredField[] {
  const relations = new Map<string, Pick<StoredField, 'target' | 'relationField'>>();
  for (const line of block.lines) {
    const [, relationField, target, scalar] = STORED_RELATION.exec(line) ?? [];
    if (target && scalar) relations.set(scalar, { target, relationField });
  }
  return block.lines.flatMap((line) => {
    const [, scalar, prismaType, optional, column] = STORED_COLUMN.exec(line) ?? [];
    if (!scalar || !prismaType || !column || scalar === 'userId') return [];
    return [{ scalar, column, prismaType, required: !optional, ...relations.get(scalar) }];
  });
}

/** Put `added` above the timestamps, and `indexes` above the table mapping. */
function insertLines(block: Block, added: readonly string[], indexes: readonly string[]): void {
  if (added.length > 0) {
    const at = block.lines.findIndex((line) => /^\s+createdAt\s/.test(line));
    block.lines.splice(at === -1 ? block.lines.length : at, 0, ...added);
  }
  if (indexes.length > 0) {
    const at = block.lines.findIndex((line) => /^\s+@@map\(/.test(line));
    block.lines.splice(at === -1 ? block.lines.length : at, 0, ...indexes);
  }
}

/**
 * Take every use of the removed models out of a block that stays: the relation line,
 * the scalar under it and its index, and the list line of a relation's other side.
 * Returns the columns that must be dropped from the block's table.
 */
function detachRemoved(block: Block, removed: ReadonlySet<string>): string[] {
  const droppedColumns: string[] = [];
  const scalars = new Set<string>();
  block.lines = block.lines.filter((line) => {
    const type = /^\s+\w+\s+(\w+)(\[\]|\?)?(\s|$)/.exec(line)?.[1];
    if (type === undefined || !removed.has(type)) return true;
    const scalar = /fields:\s*\[(\w+)\]/.exec(line)?.[1];
    if (scalar !== undefined) scalars.add(scalar);
    return false;
  });
  // A mark goes with the column it stands above.
  for (const scalar of scalars) markRetired(block, scalar, false);
  block.lines = block.lines.filter((line) => {
    const name = /^\s+(\w+)\s+\S+/.exec(line)?.[1];
    if (name !== undefined && scalars.has(name) && !line.trimStart().startsWith('@@')) {
      droppedColumns.push(/@map\("([^"]+)"\)/.exec(line)?.[1] ?? name);
      return false;
    }
    const indexed = /^\s+@@index\(\[(\w+)\]\)/.exec(line)?.[1];
    return indexed === undefined || !scalars.has(indexed);
  });
  return droppedColumns;
}

// ── The fields an entity already has ────────────────────────────────────────

/** The kinds a stored value always has a form in, by the type it is stored as. */
const CONVERTIBLE: Readonly<Record<string, readonly string[]>> = {
  Int: ['Float', 'String'],
  Float: ['String'],
  Boolean: ['String'],
  DateTime: ['String'],
};

interface KeptModel {
  model: Model;
  block: Block;
  added: ModelField[];
  stored: StoredField[];
}

/** Rewrite one stored field's lines: its column's, and its relation's when it has one. */
function rewriteField(block: Block, field: StoredField, to: { type: string }): void {
  const column = new RegExp(`^(\\s+${field.scalar}\\s+)\\w+\\??(\\s)`);
  const relation = new RegExp(
    `^(\\s+\\w+\\s+\\w+)\\??(\\s+@relation\\([^)]*fields: \\[${field.scalar}\\])`,
  );
  const mark = field.required ? '' : '?';
  block.lines = block.lines.map((line) => {
    if (column.test(line)) return line.replace(column, `$1${to.type}${mark}$2`);
    if (!field.required && relation.test(line)) {
      return line.replace(relation, '$1?$2').replace('onDelete: Cascade', 'onDelete: SetNull');
    }
    return line;
  });
}

/** Stop requiring a stored column. A relation's delete rule goes with it: a cascade would take the row. */
function relax(entry: KeptModel, field: StoredField, blocks: readonly Block[]): string[] {
  const table = entry.model.table;
  field.required = false;
  rewriteField(entry.block, field, { type: field.prismaType });
  const nullable = `-- AlterTable\nALTER TABLE "${table}" ALTER COLUMN "${field.column}" DROP NOT NULL;`;
  const target = blocks.find((block) => block.name === field.target);
  if (!target) return [nullable];
  const key = `"${table}_${field.column}_fkey"`;
  return [
    `-- DropForeignKey\nALTER TABLE "${table}" DROP CONSTRAINT ${key};`,
    nullable,
    `-- AddForeignKey\nALTER TABLE "${table}" ADD CONSTRAINT ${key} FOREIGN KEY ("${field.column}") REFERENCES "${target.table}"("id") ON DELETE SET NULL ON UPDATE CASCADE;`,
  ];
}

/** Give a stored column the kind the result asks for, or refuse where a value could be lost. */
function convert(
  entry: KeptModel,
  field: StoredField,
  wanted: ModelField,
  models: readonly Model[],
): string[] {
  const target = models.find((model) => model.entity.id === wanted.relation?.target.id)?.name;
  if (target === field.target && wanted.prismaType === field.prismaType) return [];
  const convertible = CONVERTIBLE[field.prismaType]?.includes(wanted.prismaType);
  if (target !== undefined || field.target !== undefined || !convertible) {
    throw unrenderable(
      `The field "${wanted.scalar}" of "${entry.model.entity.name}" already holds data that cannot be turned into the kind the change gives it.`,
    );
  }
  rewriteField(entry.block, field, { type: wanted.prismaType });
  field.prismaType = wanted.prismaType;
  return [
    `-- AlterTable\nALTER TABLE "${entry.model.table}" ALTER COLUMN "${field.column}" TYPE ${wanted.sqlType} USING "${field.column}"::${wanted.sqlType};`,
  ];
}

/** Bring the fields an entity already has in line with the result, loosening only. */
function changeStoredFields(
  entry: KeptModel,
  models: readonly Model[],
  blocks: readonly Block[],
): { sql: string[]; marked: boolean; retired: LooseField[]; relaxed: LooseField[] } {
  const entity = entry.model.entity.name;
  const sql: string[] = [];
  const retired: LooseField[] = [];
  const relaxed: LooseField[] = [];
  let marked = false;
  for (const field of entry.stored) {
    const wanted = entry.model.fields.find((candidate) => candidate.scalar === field.scalar);
    if (wanted) sql.push(...convert(entry, field, wanted, models));
    else retired.push({ entity, field: field.scalar });
    if (markRetired(entry.block, field.scalar, !wanted)) marked = true;
    if (field.required && !wanted?.required) {
      sql.push(...relax(entry, field, blocks));
      if (wanted) relaxed.push({ entity, field: field.scalar });
    }
    // The code is written against what the column really allows.
    if (wanted) wanted.required = field.required;
  }
  return { sql, marked, retired, relaxed };
}

// ── The diff ────────────────────────────────────────────────────────────────

function buildModels(
  plan: DomainPlan,
  kept: ReadonlySet<string>,
  blocks: readonly Block[],
): { models: Model[]; keptModels: KeptModel[]; newModels: Model[] } {
  const blockByEntity = new Map<string, Block>();
  for (const entity of plan.entities) {
    if (!kept.has(entity.id)) continue;
    const block = blockOf(entity.id, blocks);
    if (!block) {
      throw unrenderable(`The entity "${entity.name}" has no model in the app's schema to change.`);
    }
    blockByEntity.set(entity.id, block);
  }
  const models = plan.entities.map((entity: DomainEntity) => {
    const block = blockByEntity.get(entity.id);
    return buildModel(
      entity,
      plan.entities,
      block ? { name: block.name, table: block.table } : undefined,
    );
  });
  const keptModels: KeptModel[] = [];
  const newModels: Model[] = [];
  for (const model of models) {
    const block = blockByEntity.get(model.entity.id);
    if (block) keptModels.push(keepModel(model, block));
    else newModels.push(model);
  }
  return { models, keptModels, newModels };
}

/** Pair a model with the block it has, and tell its new fields from its stored ones. */
function keepModel(model: Model, block: Block): KeptModel {
  const stored = storedFields(block);
  const scalars = new Set(stored.map((field) => field.scalar));
  const declared = declaredNames(block);
  const added = model.fields.filter((field) => !scalars.has(field.scalar));
  for (const field of added) {
    // "owner" as a text and "owner" as a relation cannot both be declared.
    const names = [field.scalar, ...(field.relation ? [field.relation.relationField] : [])];
    if (names.some((name) => declared.has(name))) {
      throw unrenderable(
        `The field "${field.scalar}" of "${model.entity.name}" would take a name the app already uses for something else.`,
      );
    }
    // A column added to a table that may already hold rows cannot be NOT NULL.
    field.required = false;
  }
  return { model, block, added, stored };
}

/** The columns a kept model gains, with the index of each relation. */
function addColumns({ model, block, added }: KeptModel, models: readonly Model[]): string[] {
  insertLines(
    block,
    added.flatMap((field) => renderFieldLines(field, models)),
    added.filter((field) => field.relation).map((field) => `  @@index([${field.scalar}])`),
  );
  return added.flatMap((field) => [
    `-- AlterTable\nALTER TABLE "${model.table}" ADD COLUMN "${field.column}" ${field.sqlType};`,
    ...(field.relation
      ? [
          `-- CreateIndex\nCREATE INDEX "${model.table}_${field.column}_idx" ON "${model.table}"("${field.column}");`,
        ]
      : []),
  ]);
}

/** Put the other side of every relation this change adds into a target model that stays. */
function addBackRelations(models: readonly Model[], keptModels: readonly KeptModel[]): void {
  for (const owner of models) {
    const adding = keptModels.find((entry) => entry.model === owner)?.added ?? owner.fields;
    for (const field of adding) {
      const target = keptModels.find(
        (entry) => entry.model.entity.id === field.relation?.target.id,
      );
      if (target) insertLines(target.block, [renderBackRelationLine(owner, field)], []);
    }
  }
}

/** The plan with each field required only where its model still is. */
function heldPlan(plan: DomainPlan, models: readonly Model[]): DomainPlan {
  return {
    ...plan,
    entities: plan.entities.map((entity, at) => ({
      ...entity,
      fields: entity.fields.map((field, index) => ({
        ...field,
        required: models[at]?.fields[index]?.required ?? field.required,
      })),
    })),
  };
}

export function renderSchemaChange(
  change: ReconciledChange,
  current: CurrentFiles,
  now: Date,
): SchemaChange {
  const { preamble, blocks } = readBlocks(current.domainSchema);
  const removedBlocks = change.removedEntities
    .map((entry) => blockOf(entry.id, blocks))
    .filter((block): block is Block => block !== undefined);
  const removedNames = new Set(removedBlocks.map((block) => block.name));
  const standing = blocks.filter((block) => !removedNames.has(block.name));
  // First, so a relation moved off a removed entity is a new field of its own.
  const droppedColumns = standing.flatMap((block) =>
    detachRemoved(block, removedNames).map(
      (column) => `-- AlterTable\nALTER TABLE "${block.table}" DROP COLUMN "${column}";`,
    ),
  );

  const { models, keptModels, newModels } = buildModels(
    change.plan,
    new Set(change.keptEntityIds),
    standing,
  );
  assertNoCollision(newModels, current.reservedNames);

  const changed = keptModels.map((entry) => changeStoredFields(entry, models, standing));
  const statements = [
    ...droppedColumns,
    ...changed.flatMap((entry) => entry.sql),
    ...newModels.map(renderTableSql),
    ...keptModels.flatMap((entry) => addColumns(entry, models)),
    ...newModels.flatMap((model) => renderForeignKeys(model, models)),
    ...keptModels.flatMap(({ model, added }) =>
      renderForeignKeys({ ...model, fields: added }, models),
    ),
    ...removedBlocks.map((block) => `-- DropTable\nDROP TABLE "${block.table}" CASCADE;`),
  ];
  addBackRelations(models, keptModels);

  const answer = {
    plan: heldPlan(change.plan, models),
    retired: changed.flatMap((entry) => entry.retired),
    relaxed: changed.flatMap((entry) => entry.relaxed),
  };
  const marked = changed.some((entry) => entry.marked);
  if (statements.length === 0 && !marked)
    return { ...answer, writes: [], schema: current.domainSchema };
  const body = [
    ...standing.map(renderBlock),
    ...newModels.map((model) => renderModel(model, models)),
  ].join('\n');
  const schema = `${preamble}\n${body === '' ? '' : `\n${body}`}`;
  return {
    ...answer,
    schema,
    writes: [
      { path: DOMAIN_SCHEMA_PATH, content: schema },
      // A mark is a comment: the database has nothing to run for it.
      ...(statements.length === 0
        ? []
        : [
            {
              path: `${migrationDirectory(current, now, CHANGE_MIGRATION_NAME)}/migration.sql`,
              content: `${statements.join('\n\n')}\n`,
            },
          ]),
    ],
  };
}
