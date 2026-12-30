// MOTIR-13575 — the stage vocabulary of a change to a directly built app: the
// closed three-value list pinned to the Prisma enum and to the container's own
// list, the sentence each stage carries, and the one sentence lookup both
// vocabularies share. Pure: no database.
import { describe, expect, it } from 'vitest';
import { GenerationStage as PrismaGenerationStage } from '@/generated/prisma/client';
import {
  CONTAINER_REPORTED_CHANGE_STAGES,
  CONTAINER_REPORTED_STAGES,
  GENERATION_ENV,
  GENERATION_JOB_REASONS,
} from '@/lib/generationJob/vocabulary';
import {
  CHANGE_STAGES,
  CHANGE_STAGE_TEXT,
  assertChangeStage,
  assertStageEventStage,
  isChangeStage,
  isStageEventStage,
  stageEventText,
} from '@/lib/hosting/changeStageEvents';
import { GenerationStageInvalidError } from '@/lib/hosting/errors';
import {
  GENERATION_STAGES,
  GENERATION_STAGE_TEXT,
  assertPlainStageText,
} from '@/lib/hosting/generationStageEvents';

describe('CHANGE_STAGES', () => {
  it('holds exactly the three stages, in the order a change reaches them', () => {
    expect([...CHANGE_STAGES]).toEqual([
      'change_entities_schema',
      'change_screens',
      'change_domain_logic',
    ]);
  });

  it("is the Prisma enum's values minus the first build's five", () => {
    const firstBuild: readonly string[] = GENERATION_STAGES;
    expect(Object.values(PrismaGenerationStage).filter((v) => !firstBuild.includes(v))).toEqual([
      ...CHANGE_STAGES,
    ]);
  });

  it('is the list the container may report', () => {
    expect([...CONTAINER_REPORTED_CHANGE_STAGES]).toEqual([...CHANGE_STAGES]);
  });

  it('accepts exactly the three in isChangeStage and assertChangeStage', () => {
    for (const stage of CHANGE_STAGES) {
      expect(isChangeStage(stage)).toBe(true);
      expect(() => assertChangeStage(stage)).not.toThrow();
    }
    for (const other of [...GENERATION_STAGES, 'CHANGE_SCREENS', 'change_everything', '']) {
      expect(isChangeStage(other)).toBe(false);
      expect(() => assertChangeStage(other)).toThrow(GenerationStageInvalidError);
    }
    expect(() => assertChangeStage('nope')).toThrowError(
      expect.objectContaining({ code: 'GENERATION_STAGE_INVALID', value: 'nope' }),
    );
  });
});

describe('CHANGE_STAGE_TEXT', () => {
  it('has one plain sentence per change stage and nothing else', () => {
    expect(Object.keys(CHANGE_STAGE_TEXT).sort()).toEqual([...CHANGE_STAGES].sort());
    for (const stage of CHANGE_STAGES) {
      expect(() => assertPlainStageText(CHANGE_STAGE_TEXT[stage])).not.toThrow();
    }
  });

  it('says the published sentences', () => {
    expect(CHANGE_STAGE_TEXT).toEqual({
      change_entities_schema: 'Updating the structure that stores your data.',
      change_screens: 'Updating the screens you will use.',
      change_domain_logic: 'Updating what your app does: its actions and the AI-backed ones.',
    });
  });
});

describe('the stage of either vocabulary', () => {
  it('stageEventText returns the sentence of each of the eight stages', () => {
    for (const stage of GENERATION_STAGES) {
      expect(stageEventText(stage)).toBe(GENERATION_STAGE_TEXT[stage]);
    }
    for (const stage of CHANGE_STAGES) expect(stageEventText(stage)).toBe(CHANGE_STAGE_TEXT[stage]);
  });

  it('isStageEventStage and assertStageEventStage accept the eight and refuse the rest', () => {
    for (const stage of [...GENERATION_STAGES, ...CHANGE_STAGES]) {
      expect(isStageEventStage(stage)).toBe(true);
      expect(() => assertStageEventStage(stage)).not.toThrow();
    }
    for (const other of ['', 'deploy', 'Change_Screens']) {
      expect(isStageEventStage(other)).toBe(false);
      expect(() => assertStageEventStage(other)).toThrow(GenerationStageInvalidError);
    }
  });
});

describe('the container contract', () => {
  it('names the two change inputs', () => {
    expect(GENERATION_ENV.changeText).toBe('MOTIR_GENERATION_CHANGE_TEXT');
    expect(GENERATION_ENV.changeManifest).toBe('MOTIR_GENERATION_CHANGE_MANIFEST');
  });

  it('leaves the first build’s reported stages and the job reasons as shipped', () => {
    expect([...CONTAINER_REPORTED_STAGES]).toEqual([
      'designing_domain',
      'writing_schema',
      'writing_screens',
    ]);
    expect(Object.keys(GENERATION_JOB_REASONS)).toEqual([
      'stoppedForNoCredit',
      'stopped',
      'refusedPaths',
      'notBooted',
      'noResult',
    ]);
  });
});
