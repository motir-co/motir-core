// The stage vocabulary of a first-build generation run (Story MOTIR-8361 ·
// MOTIR-13150): the five stages a job reaches, in the order a run usually reaches
// them, and the one plain-language sentence each carries. The Prisma enum
// `GenerationStage` holds the same values — a test pins the two lists together.
//
// The sentence is never caller-supplied: the recorder fills it from the total map
// below, so the plain-language and forbidden-word contract has ONE enforcement
// point. Kept free of Prisma so the job and the progress view can import it
// without a database.

import { GenerationStageInvalidError, GenerationStageTextInvalidError } from './errors';

export const GENERATION_STAGES = [
  'reading_idea',
  'designing_domain',
  'writing_schema',
  'writing_screens',
  'finishing',
] as const;
export type GenerationStage = (typeof GENERATION_STAGES)[number];

export function isGenerationStage(value: string): value is GenerationStage {
  return (GENERATION_STAGES as readonly string[]).includes(value);
}

export function assertGenerationStage(value: string): asserts value is GenerationStage {
  if (!isGenerationStage(value)) throw new GenerationStageInvalidError(value);
}

/** One status sentence and nothing more. */
export const GENERATION_STAGE_TEXT_MAX_LENGTH = 140;

/** The sentence each stage carries — the same words on every record of that stage. */
export const GENERATION_STAGE_TEXT: Readonly<Record<GenerationStage, string>> = {
  reading_idea: 'Reading your idea.',
  designing_domain: 'Working out what your app needs: its things, screens and actions.',
  writing_schema: 'Writing the structure that stores your data.',
  writing_screens: 'Writing the screens you will use.',
  finishing: 'Finishing up and saving your app.',
};

// A word the product never uses for an app a person builds: the English word in
// any case, and its Chinese rendering. The two spellings are assembled here so
// this file does not itself hold the word.
const FORBIDDEN_WORDS = [['proto', 'type'].join(''), String.fromCharCode(0x539f, 0x578b)];

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Throws unless `text` is one non-empty line within the limit, free of control
 *  characters and of the forbidden words. */
export function assertPlainStageText(text: string): void {
  if (text.trim() === '') throw new GenerationStageTextInvalidError('empty');
  if (/[\r\n]/.test(text)) throw new GenerationStageTextInvalidError('more than one line');
  if (CONTROL_CHARACTERS.test(text)) throw new GenerationStageTextInvalidError('control character');
  if (text.length > GENERATION_STAGE_TEXT_MAX_LENGTH) {
    throw new GenerationStageTextInvalidError('too long');
  }
  const lower = text.toLowerCase();
  if (FORBIDDEN_WORDS.some((word) => lower.includes(word))) {
    throw new GenerationStageTextInvalidError('forbidden word');
  }
}
