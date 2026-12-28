// The stage vocabulary of a change to a directly built app (Story MOTIR-9816 ·
// MOTIR-13575): the three stages a change job reaches, in the order a change
// reaches them, and the one plain-language sentence each carries. The Prisma enum
// `GenerationStage` holds these values beside the first build's five — a test pins
// the lists together.
//
// A change run shows a fourth row, the deploy. It is not a stage event: it is read
// from the deploy record, and it is not in this list.
//
// `stageEventText` is the ONE lookup that turns a stage of either vocabulary into
// its sentence, so the recorder keeps one sentence source and the plain-text guard
// keeps one call site. Kept free of Prisma, like its first-build sibling.

import { GenerationStageInvalidError } from './errors';
import {
  GENERATION_STAGE_TEXT,
  isGenerationStage,
  type GenerationStage,
} from './generationStageEvents';

export const CHANGE_STAGES = [
  'change_entities_schema',
  'change_screens',
  'change_domain_logic',
] as const;
export type ChangeStage = (typeof CHANGE_STAGES)[number];

/** A stage a stage event can carry: a first-build stage or a change stage. */
export type StageEventStage = GenerationStage | ChangeStage;

export function isChangeStage(value: string): value is ChangeStage {
  return (CHANGE_STAGES as readonly string[]).includes(value);
}

/** Throws the shipped typed refusal: a change stage is a generation stage of the same enum. */
export function assertChangeStage(value: string): asserts value is ChangeStage {
  if (!isChangeStage(value)) throw new GenerationStageInvalidError(value);
}

/** The sentence each change stage carries — the same words on every record of that stage. */
export const CHANGE_STAGE_TEXT: Readonly<Record<ChangeStage, string>> = {
  change_entities_schema: 'Updating the structure that stores your data.',
  change_screens: 'Updating the screens you will use.',
  change_domain_logic: 'Updating what your app does: its actions and the AI-backed ones.',
};

export function isStageEventStage(value: string): value is StageEventStage {
  return isGenerationStage(value) || isChangeStage(value);
}

/** Throws the typed refusal unless `value` is a stage of either vocabulary. */
export function assertStageEventStage(value: string): asserts value is StageEventStage {
  if (!isGenerationStage(value)) assertChangeStage(value);
}

/** The sentence of a stage of either vocabulary. */
export function stageEventText(stage: StageEventStage): string {
  return isChangeStage(stage) ? CHANGE_STAGE_TEXT[stage] : GENERATION_STAGE_TEXT[stage];
}
