// MOTIR-13150 — the stage vocabulary of a first-build generation run: the closed
// five-value list pinned to the Prisma enum, and the plain-language sentence each
// stage carries. Pure: no database.
import { describe, expect, it } from 'vitest';
import { GenerationStage as PrismaGenerationStage } from '@/generated/prisma/client';
import { CHANGE_STAGES } from '@/lib/hosting/changeStageEvents';
import { GenerationStageInvalidError, GenerationStageTextInvalidError } from '@/lib/hosting/errors';
import {
  GENERATION_STAGES,
  GENERATION_STAGE_TEXT,
  GENERATION_STAGE_TEXT_MAX_LENGTH,
  assertGenerationStage,
  assertPlainStageText,
  isGenerationStage,
} from '@/lib/hosting/generationStageEvents';

// The two spellings the product never uses, assembled so this file's own text is
// the only place the assertions need them.
const BANNED_ENGLISH = ['proto', 'type'].join('');
const BANNED_CHINESE = String.fromCharCode(0x539f, 0x578b);

describe('GENERATION_STAGES', () => {
  it('holds exactly the five stages, in the order a run reaches them', () => {
    expect([...GENERATION_STAGES]).toEqual([
      'reading_idea',
      'designing_domain',
      'writing_schema',
      'writing_screens',
      'finishing',
    ]);
  });

  it('with the change stages, matches the Prisma enum value for value and in order', () => {
    // The enum holds the first build's five, then the stages a change reaches.
    expect(Object.values(PrismaGenerationStage)).toEqual([...GENERATION_STAGES, ...CHANGE_STAGES]);
  });

  it('accepts exactly the five stages in isGenerationStage and assertGenerationStage', () => {
    for (const stage of GENERATION_STAGES) {
      expect(isGenerationStage(stage)).toBe(true);
      expect(() => assertGenerationStage(stage)).not.toThrow();
    }
    for (const other of ['', 'READING_IDEA', 'done', 'reading_idea ']) {
      expect(isGenerationStage(other)).toBe(false);
      expect(() => assertGenerationStage(other)).toThrow(GenerationStageInvalidError);
    }
    expect(() => assertGenerationStage('nope')).toThrowError(
      expect.objectContaining({ code: 'GENERATION_STAGE_INVALID', value: 'nope' }),
    );
  });
});

describe('GENERATION_STAGE_TEXT', () => {
  it('has a value for each stage and nothing else', () => {
    expect(Object.keys(GENERATION_STAGE_TEXT).sort()).toEqual([...GENERATION_STAGES].sort());
  });

  it.each([...GENERATION_STAGES])('keeps the %s sentence plain', (stage) => {
    const text = GENERATION_STAGE_TEXT[stage];
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(GENERATION_STAGE_TEXT_MAX_LENGTH);
    expect(text).not.toMatch(/[\r\n]/);
    expect(text).not.toMatch(/\p{Cc}/u);
    expect(text.toLowerCase()).not.toContain(BANNED_ENGLISH);
    expect(text).not.toContain(BANNED_CHINESE);
    expect(() => assertPlainStageText(text)).not.toThrow();
  });

  it('names the limit as 140 characters', () => {
    expect(GENERATION_STAGE_TEXT_MAX_LENGTH).toBe(140);
  });

  it('carries no banned word in any stage value, enum value or error code it adds', () => {
    const everything = [
      ...GENERATION_STAGES,
      ...Object.values(PrismaGenerationStage),
      new GenerationStageInvalidError('x').code,
      new GenerationStageTextInvalidError('x').code,
    ]
      .join(' ')
      .toLowerCase();
    expect(everything).not.toContain(BANNED_ENGLISH);
    expect(everything).not.toContain(BANNED_CHINESE);
  });
});

describe('assertPlainStageText', () => {
  it('accepts a line of exactly the limit', () => {
    expect(() => assertPlainStageText('a'.repeat(GENERATION_STAGE_TEXT_MAX_LENGTH))).not.toThrow();
  });

  it.each([
    ['empty', '', 'empty'],
    ['blank', '   ', 'empty'],
    ['multi-line', 'one\ntwo', 'more than one line'],
    ['carriage return', 'one\rtwo', 'more than one line'],
    ['control character', 'bell\u0007', 'control character'],
    ['over length', 'a'.repeat(GENERATION_STAGE_TEXT_MAX_LENGTH + 1), 'too long'],
    ['banned English word', `A ${BANNED_ENGLISH} of your app`, 'forbidden word'],
    ['banned English word in capitals', `A ${BANNED_ENGLISH.toUpperCase()}`, 'forbidden word'],
    ['banned Chinese word', `你的${BANNED_CHINESE}`, 'forbidden word'],
  ])('refuses %s', (_name, text, reason) => {
    expect(() => assertPlainStageText(text)).toThrow(GenerationStageTextInvalidError);
    expect(() => assertPlainStageText(text)).toThrowError(
      expect.objectContaining({ code: 'GENERATION_STAGE_TEXT_INVALID', reason }),
    );
  });
});
