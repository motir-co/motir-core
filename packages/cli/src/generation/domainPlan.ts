// The domain plan a first-build run designs, and the strict parser for the
// model's reply (MOTIR-13152).
//
// The plan is a value in memory. The parser REFUSES rather than defaults: it
// never drops a bad entry, never substitutes a value, and never trusts an id or
// the destination flag the reply carries — ids and `hasMultipleDestinations`
// are derived here.

import { DomainDesignError } from './domainDesignErrors.js';
import type { ServedUseCase } from './rulePackLoader.js';

export const FIELD_KINDS = [
  'string',
  'text',
  'int',
  'float',
  'boolean',
  'date',
  'relation',
] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

export const ACTION_KINDS = ['data', 'ai'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export interface DomainField {
  name: string;
  kind: FieldKind;
  required: boolean;
  /** The id of the entity a `relation` field points at. */
  relatedEntityId?: string;
}

export interface DomainEntity {
  id: string;
  name: string;
  fields: DomainField[];
}

export interface DomainScreen {
  id: string;
  name: string;
  destination: string;
  entityIds: string[];
}

export interface DomainAction {
  id: string;
  name: string;
  kind: ActionKind;
  description: string;
  entityId?: string;
}

export interface DomainPlan {
  hostingUseCase: ServedUseCase;
  entities: DomainEntity[];
  screens: DomainScreen[];
  actions: DomainAction[];
  /** True when the screens name more than one destination. Derived, never read from the reply. */
  hasMultipleDestinations: boolean;
}

type Json = Record<string, unknown>;

const invalid = (reason: string): DomainDesignError =>
  new DomainDesignError('invalid_reply', reason);

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The deterministic id of a thing: its kind and its name as a kebab-case slug. */
export function deriveId(kind: 'entity' | 'screen' | 'action', name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug === '')
    throw invalid(`The ${kind} "${name}" has no letters or digits to build an id from.`);
  return `${kind}-${slug}`;
}

/** At most one surrounding fenced code block is removed. */
export function stripFence(text: string): string {
  const match = /^\s*```[A-Za-z0-9_-]*\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  return match ? (match[1] as string) : text;
}

function text(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`${where} must be a non-empty string.`);
  }
  return value.trim();
}

function list(value: unknown, where: string): Json[] {
  if (!Array.isArray(value)) throw invalid(`${where} must be a list.`);
  return value.map((item, index) => {
    if (!isObject(item)) throw invalid(`${where} entry ${index + 1} must be an object.`);
    return item;
  });
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value))
    return value as T;
  throw invalid(`${where} must be one of ${allowed.join(', ')}.`);
}

function unique(ids: string[], what: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw invalid(`Two ${what} resolve to the same id "${id}".`);
    seen.add(id);
  }
}

/** Resolves a reference to a declared entity, by its name or by its derived id. */
function entityResolver(entities: { id: string; name: string }[]) {
  return (reference: unknown, where: string): string => {
    const wanted = text(reference, where);
    const found = entities.find(
      (entity) => entity.id === wanted || entity.name.toLowerCase() === wanted.toLowerCase(),
    );
    if (!found) throw invalid(`${where} names the entity "${wanted}", which is not declared.`);
    return found.id;
  };
}

function parseEntityShells(raw: Json[]): { id: string; name: string; fields: Json[] }[] {
  const shells = raw.map((entity, index) => {
    const name = text(entity.name, `Entity ${index + 1} name`);
    return {
      id: deriveId('entity', name),
      name,
      fields: list(entity.fields, `Entity "${name}" fields`),
    };
  });
  unique(
    shells.map((shell) => shell.id),
    'entities',
  );
  return shells;
}

function parseField(
  field: Json,
  entityName: string,
  resolve: ReturnType<typeof entityResolver>,
): DomainField {
  const name = text(field.name, `A field of "${entityName}"`);
  const where = `Field "${name}" of "${entityName}"`;
  const kind = oneOf(field.kind, FIELD_KINDS, `${where} kind`);
  if (typeof field.required !== 'boolean')
    throw invalid(`${where} must say whether it is required.`);
  if (kind !== 'relation') return { name, kind, required: field.required };
  return {
    name,
    kind,
    required: field.required,
    relatedEntityId: resolve(field.relation, `${where} relation`),
  };
}

function parseEntities(raw: Json[]): DomainEntity[] {
  const shells = parseEntityShells(raw);
  const resolve = entityResolver(shells);
  return shells.map((shell) => {
    const fields = shell.fields.map((field) => parseField(field, shell.name, resolve));
    if (fields.length === 0) throw invalid(`Entity "${shell.name}" has no fields.`);
    unique(
      fields.map((field) => field.name.toLowerCase()),
      `fields of "${shell.name}"`,
    );
    return { id: shell.id, name: shell.name, fields };
  });
}

function parseScreens(raw: Json[], resolve: ReturnType<typeof entityResolver>): DomainScreen[] {
  const screens = raw.map((screen, index) => {
    const name = text(screen.name, `Screen ${index + 1} name`);
    const entities = screen.entities === undefined ? [] : screen.entities;
    if (!Array.isArray(entities)) throw invalid(`Screen "${name}" entities must be a list.`);
    return {
      id: deriveId('screen', name),
      name,
      destination: text(screen.destination, `Screen "${name}" destination`),
      entityIds: entities.map((entity) => resolve(entity, `Screen "${name}" entity`)),
    };
  });
  unique(
    screens.map((screen) => screen.id),
    'screens',
  );
  return screens;
}

function parseActions(raw: Json[], resolve: ReturnType<typeof entityResolver>): DomainAction[] {
  const actions = raw.map((action, index): DomainAction => {
    const name = text(action.name, `Action ${index + 1} name`);
    const base = {
      id: deriveId('action', name),
      name,
      kind: oneOf(action.kind, ACTION_KINDS, `Action "${name}" kind`),
      description: text(action.description, `Action "${name}" description`),
    };
    if (action.entity === undefined || action.entity === null) return base;
    return { ...base, entityId: resolve(action.entity, `Action "${name}" entity`) };
  });
  unique(
    actions.map((action) => action.id),
    'actions',
  );
  return actions;
}

/**
 * Validate a model reply into a plan. Throws `DomainDesignError` "invalid_reply"
 * with a one-line reason for anything else; nothing is defaulted.
 */
export function parseDomainPlan(reply: string, hostingUseCase: ServedUseCase): DomainPlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(reply));
  } catch (cause) {
    throw new DomainDesignError('invalid_reply', 'The reply is not a JSON object.', { cause });
  }
  if (!isObject(parsed)) throw invalid('The reply is not a JSON object.');
  const entities = parseEntities(list(parsed.entities, 'The entities'));
  if (entities.length === 0) throw invalid('The reply names no entity.');
  const resolve = entityResolver(entities);
  const screens = parseScreens(list(parsed.screens, 'The screens'), resolve);
  if (screens.length === 0) throw invalid('The reply names no screen.');
  const actions = parseActions(list(parsed.actions ?? [], 'The actions'), resolve);
  const destinations = new Set(screens.map((screen) => screen.destination.toLowerCase()));
  return {
    hostingUseCase,
    entities,
    screens,
    actions,
    hasMultipleDestinations: destinations.size > 1,
  };
}
