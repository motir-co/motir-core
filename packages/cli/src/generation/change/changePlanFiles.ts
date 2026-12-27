// The pure renderer of a change (MOTIR-13581): the reconciled plan, its schema change
// (`changeSchema.ts`), the model's validated files and the copy's current file contents go
// in; the writes, the deletions and the reported entries come out. No I/O, no git, no
// model call. Message keys stay add-only.

import {
  DOMAIN_SCHEMA_PATH,
  EN_MESSAGES_PATH,
  ZH_MESSAGES_PATH,
  mergeCatalogue,
  screenPagePath,
  type CurrentFiles,
  type FileWrite,
  type GeneratedMessages,
  type WrittenEntry,
} from '../write/domainPlanFiles.js';
import type { ReconciledChange } from './changePlan.js';
import type { SchemaChange } from './changeSchema.js';

const SCREEN_ROUTE_GROUP = 'app/(authed)/(domain)/';

export interface RenderChangeInput {
  change: ReconciledChange;
  generatedFiles: readonly FileWrite[];
  messages: GeneratedMessages;
  current: Pick<CurrentFiles, 'enMessages' | 'zhMessages'>;
  /** What `renderSchemaChange` answered for this change. */
  schemaChange: SchemaChange;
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

// ── The renderer ────────────────────────────────────────────────────────────

export function renderChangeWrites(input: RenderChangeInput): RenderedChange {
  const { change, generatedFiles, messages, current, schemaChange } = input;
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
    schemaWrites: schemaChange.writes,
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
