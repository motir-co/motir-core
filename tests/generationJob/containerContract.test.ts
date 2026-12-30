import { describe, expect, it } from 'vitest';
import { GENERATION_ENV, GENERATION_JOB_CONTROLS } from '@/lib/generationJob/vocabulary';
import { RESUME_STAGE_INPUT } from '../../packages/cli/src/generation/generatorInputs';
import { STAGE_CONTROLS } from '../../packages/cli/src/generation/generatorReporter';

// The container cannot import the job's vocabulary, so each side names these itself.
describe('the job and its container', () => {
  it('name the same answers to a stage report', () => {
    expect([...STAGE_CONTROLS]).toEqual([...GENERATION_JOB_CONTROLS]);
  });

  it('name the same resume input', () => {
    expect(RESUME_STAGE_INPUT).toBe(GENERATION_ENV.resumeStage);
  });
});
