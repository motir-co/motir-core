// The saved work of a generation run (MOTIR-13749): what its finished stages produced, as
// one JSON string the job stores beside the job and hands back, unread, to the container
// that resumes it. The container alone owns the shape and its version.
//
// It holds the design and the file contents the run writes into the repository, and no
// credential. Reading is strict: a string that is not this version, this kind of run and
// this very stage answers null, and the run starts from its first stage.

import type { ChangeStage } from '../../../../lib/hosting/changeStageEvents';
import type { ReconciledChange } from './change/changePlan.js';
import type { RenderedChange } from './change/changePlanFiles.js';
import { ACTION_KINDS, FIELD_KINDS, type DomainPlan } from './domainPlan.js';
import type { ReportedEntry } from './generatorReporter.js';

export const SNAPSHOT_VERSION = 1;

/** What a first build's write step landed. */
export interface FirstBuildWritten {
  commitSha: string;
  entities: ReportedEntry[];
  screens: ReportedEntry[];
  hasMultipleDestinations: boolean;
}

/** A first build's saved work at each stage that has any. */
export type FirstBuildWork =
  | { stage: 'writing_schema'; plan: DomainPlan }
  | { stage: 'writing_screens'; written: FirstBuildWritten };

/** A change's saved work: the same at both later stages, because all of it is rendered first. */
export interface ChangeWork {
  stage: Exclude<ChangeStage, 'change_entities_schema'>;
  change: ReconciledChange;
  rendered: RenderedChange;
}

type Mode = 'first_build' | 'change';
type Check = (value: unknown) => boolean;

const text: Check = (value) => typeof value === 'string' && value !== '';
const content: Check = (value) => typeof value === 'string';
const flag: Check = (value) => typeof value === 'boolean';
const listOf =
  (item: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(item);
const oneOf =
  (values: readonly string[]): Check =>
  (value) =>
    values.includes(value as string);
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const shape =
  (keys: Record<string, Check>): Check =>
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    Object.entries(keys).every(([key, check]) => check((value as Record<string, unknown>)[key]));

const entries = listOf(shape({ id: text, name: text, filePath: text }));
const writes = listOf(shape({ path: text, content }));
const domainPlan = shape({
  hostingUseCase: text,
  hasMultipleDestinations: flag,
  entities: listOf(
    shape({
      id: text,
      name: text,
      fields: listOf(
        shape({
          name: text,
          kind: oneOf(FIELD_KINDS),
          required: flag,
          relatedEntityId: optional(text),
        }),
      ),
    }),
  ),
  screens: listOf(shape({ id: text, name: text, destination: text, entityIds: listOf(text) })),
  actions: listOf(
    shape({
      id: text,
      name: text,
      kind: oneOf(ACTION_KINDS),
      description: text,
      entityId: optional(text),
    }),
  ),
});
const firstBuildWork: Record<FirstBuildWork['stage'], Check> = {
  writing_schema: shape({ plan: domainPlan }),
  writing_screens: shape({
    written: shape({
      commitSha: text,
      entities: entries,
      screens: entries,
      hasMultipleDestinations: flag,
    }),
  }),
};
const changeWork = shape({
  change: shape({
    plan: domainPlan,
    keptEntityIds: listOf(text),
    keptScreenIds: listOf(text),
    removedEntities: entries,
    removedScreens: entries,
  }),
  rendered: shape({
    schemaWrites: writes,
    screenWrites: writes,
    logicWrites: writes,
    deletions: listOf(text),
    entities: entries,
    screens: entries,
  }),
});

const write = (mode: Mode, work: object): string =>
  JSON.stringify({ version: SNAPSHOT_VERSION, mode, ...work });

function read(snapshot: string, mode: Mode, stage: string, check: Check): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot);
  } catch {
    return null;
  }
  const named = shape({
    version: (value) => value === SNAPSHOT_VERSION,
    mode: (value) => value === mode,
    stage: (value) => value === stage,
  });
  return named(parsed) && check(parsed) ? parsed : null;
}

export const writeFirstBuildSnapshot = (work: FirstBuildWork): string => write('first_build', work);

export const writeChangeSnapshot = (work: ChangeWork): string => write('change', work);

/** The first build's work saved for `stage`, or null when the string is not that. */
export function readFirstBuildSnapshot(
  snapshot: string,
  stage: FirstBuildWork['stage'],
): FirstBuildWork | null {
  return read(snapshot, 'first_build', stage, firstBuildWork[stage]) as FirstBuildWork | null;
}

/** The change's work saved for `stage`, or null when the string is not that. */
export function readChangeSnapshot(
  snapshot: string,
  stage: ChangeWork['stage'],
): ChangeWork | null {
  return read(snapshot, 'change', stage, changeWork) as ChangeWork | null;
}
