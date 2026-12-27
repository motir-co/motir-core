// The pure renderer of a change (MOTIR-13581): the reconciled plan, the model's validated
// files and the copy's current file contents go in; the writes, the deletions and the
// reported entries come out. No I/O, no git, no model call.
//
// ⚠️ THE SCHEMA IS A DIFF AGAINST THE CHECKOUT, NEVER A REWRITE. A new entity's model
// block is appended, a field an existing entity gained goes into that entity's own block,
// a removed entity's block is taken out, and ONE NEW migration carries the create, alter
// and drop statements for exactly that difference. An existing migration is never
// touched: the app's data depends on it. Message keys stay add-only.
//
// The blocks it edits were all written by the first build's renderer or by this one —
// the model may not write a schema path — so their lines have one known shape. The model
// blocks and the table SQL come from the first build's own helpers.

import type { DomainEntity, DomainPlan } from '../domainPlan.js';
import {
  DOMAIN_SCHEMA_PATH,
  EN_MESSAGES_PATH,
  ZH_MESSAGES_PATH,
  assertNoCollision,
  buildModel,
  mergeCatalogue,
  migrationDirectory,
  renderBackRelationLine,
  renderFieldLines,
  renderForeignKeys,
  renderModel,
  renderTableSql,
  screenPagePath,
  type CurrentFiles,
  type FileWrite,
  type GeneratedMessages,
  type Model,
  type ModelField,
  type WrittenEntry,
} from '../write/domainPlanFiles.js';
import { GenerationWriteError } from '../write/errors.js';
import type { ReconciledChange } from './changePlan.js';

export const CHANGE_MIGRATION_NAME = 'change_domain_models';
const SCREEN_ROUTE_GROUP = 'app/(authed)/(domain)/';

export interface RenderChangeInput {
  change: ReconciledChange;
  generatedFiles: readonly FileWrite[];
  messages: GeneratedMessages;
  current: CurrentFiles;
  /** The migration's timestamp source; tests pin it. */
  now: Date;
}

export interface RenderedChange {
  /** The schema and its one new migration; empty when the change leaves the schema alone. */
  schemaWrites: FileWrite[];
  /** The screen files the model wrote. */
  screenWrites: FileWrite[];
  /** Every other file the model wrote, then the two catalogues when keys were added. */
  logicWrites: FileWrite[];
  /** The pages of the screens the change removes. */
  deletions: string[];
  entities: WrittenEntry[];
  screens: WrittenEntry[];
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

/** The scalar names a block already declares. */
function scalarsOf(block: Block): Set<string> {
  const names = new Set<string>();
  for (const line of block.lines) {
    const match = /^\s+(\w+)\s+\S+/.exec(line);
    if (match && !line.trimStart().startsWith('@@')) names.add(match[1] as string);
  }
  return names;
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

// ── The diff ────────────────────────────────────────────────────────────────

interface KeptModel {
  model: Model;
  block: Block;
  added: ModelField[];
}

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
    if (!block) {
      newModels.push(model);
      continue;
    }
    const existing = scalarsOf(block);
    // A column added to a table that may already hold rows cannot be NOT NULL.
    const added = model.fields.filter((field) => !existing.has(field.scalar));
    for (const field of added) field.required = false;
    keptModels.push({ model, block, added });
  }
  return { models, keptModels, newModels };
}

function renderSchemaChange(
  change: ReconciledChange,
  current: CurrentFiles,
  now: Date,
): FileWrite[] {
  const { preamble, blocks } = readBlocks(current.domainSchema);
  const removedBlocks = change.removedEntities
    .map((entry) => blockOf(entry.id, blocks))
    .filter((block): block is Block => block !== undefined);
  const removedNames = new Set(removedBlocks.map((block) => block.name));
  const standing = blocks.filter((block) => !removedNames.has(block.name));

  const { models, keptModels, newModels } = buildModels(
    change.plan,
    new Set(change.keptEntityIds),
    standing,
  );
  assertNoCollision(newModels, current.reservedNames);

  const sql: string[] = newModels.map(renderTableSql);
  const foreignKeys: string[] = newModels.flatMap((model) => renderForeignKeys(model, models));
  for (const { model, block, added } of keptModels) {
    if (added.length === 0) continue;
    insertLines(
      block,
      added.flatMap((field) => renderFieldLines(field, models)),
      added.filter((field) => field.relation).map((field) => `  @@index([${field.scalar}])`),
    );
    for (const field of added) {
      sql.push(
        `-- AlterTable\nALTER TABLE "${model.table}" ADD COLUMN "${field.column}" ${field.sqlType};`,
      );
      if (field.relation) {
        sql.push(
          `-- CreateIndex\nCREATE INDEX "${model.table}_${field.column}_idx" ON "${model.table}"("${field.column}");`,
        );
      }
    }
    foreignKeys.push(...renderForeignKeys({ ...model, fields: added }, models));
  }
  // The other side of every relation this change adds to a model that stays.
  for (const owner of models) {
    const ownerKept = keptModels.find((entry) => entry.model === owner);
    const adding = ownerKept ? ownerKept.added : owner.fields;
    for (const field of adding) {
      const target = keptModels.find(
        (entry) => entry.model.entity.id === field.relation?.target.id,
      );
      if (field.relation && target) {
        insertLines(target.block, [renderBackRelationLine(owner, field)], []);
      }
    }
  }
  const drops: string[] = [];
  for (const block of standing) {
    for (const column of detachRemoved(block, removedNames)) {
      drops.push(`-- AlterTable\nALTER TABLE "${block.table}" DROP COLUMN "${column}";`);
    }
  }
  for (const block of removedBlocks) {
    drops.push(`-- DropTable\nDROP TABLE "${block.table}" CASCADE;`);
  }

  const statements = [...sql, ...foreignKeys, ...drops];
  if (statements.length === 0) return [];
  const body = [
    ...standing.map(renderBlock),
    ...newModels.map((model) => renderModel(model, models)),
  ].join('\n');
  return [
    { path: DOMAIN_SCHEMA_PATH, content: `${preamble}\n${body === '' ? '' : `\n${body}`}` },
    {
      path: `${migrationDirectory(current, now, CHANGE_MIGRATION_NAME)}/migration.sql`,
      content: `${statements.join('\n\n')}\n`,
    },
  ];
}

// ── The renderer ────────────────────────────────────────────────────────────

export function renderChangeWrites(input: RenderChangeInput): RenderedChange {
  const { change, generatedFiles, messages, current, now } = input;
  const logicWrites = generatedFiles.filter((file) => !file.path.startsWith(SCREEN_ROUTE_GROUP));
  if (Object.keys(messages.en).length > 0) {
    logicWrites.push(
      {
        path: EN_MESSAGES_PATH,
        content: mergeCatalogue(current.enMessages, messages.en, EN_MESSAGES_PATH),
      },
      {
        path: ZH_MESSAGES_PATH,
        content: mergeCatalogue(current.zhMessages, messages.zh, ZH_MESSAGES_PATH),
      },
    );
  }
  const screens = change.plan.screens.map((screen) => ({
    name: screen.name,
    filePath: screenPagePath(screen),
    id: screen.id,
  }));
  const written = new Set(generatedFiles.map((file) => file.path));
  const standingPages = new Set(screens.map((screen) => screen.filePath));
  return {
    schemaWrites: renderSchemaChange(change, current, now),
    screenWrites: generatedFiles.filter((file) => file.path.startsWith(SCREEN_ROUTE_GROUP)),
    logicWrites,
    deletions: change.removedScreens
      .map((entry) => entry.filePath)
      .filter((path) => !written.has(path) && !standingPages.has(path)),
    entities: change.plan.entities.map((entity) => ({
      name: entity.name,
      filePath: DOMAIN_SCHEMA_PATH,
      id: entity.id,
    })),
    screens,
  };
}
