import { describe, expect, it } from 'vitest';
import {
  CHANGE_INPUTS,
  CHANGE_LAUNCH_INPUTS,
  GENERATOR_INPUTS,
  isChangeLaunch,
  isGeneratorLaunch,
  missingChangeInputs,
  missingGeneratorInputs,
  readChangeInputs,
  readGeneratorInputs,
  RESUME_STAGE_INPUT,
} from '../../src/generation/generatorInputs.js';

const full = (): Record<string, string> =>
  Object.fromEntries(GENERATOR_INPUTS.map((name) => [name, `${name}-value`]));

describe('the generator launch inputs', () => {
  it('names exactly the eight inputs the job sends', () => {
    expect([...GENERATOR_INPUTS]).toEqual([
      'MOTIR_GENERATION_IDEA',
      'MOTIR_GENERATION_USE_CASE',
      'MOTIR_GENERATION_REPOSITORY',
      'MOTIR_GENERATION_REPORT_URL',
      'MOTIR_GENERATION_REPORT_TOKEN',
      'MOTIR_GENERATION_REPO_TOKEN',
      'LLM_GATEWAY_BASE_URL',
      'LLM_GATEWAY_TOKEN',
    ]);
  });

  it('is a generator launch only when the report URL is set and not blank', () => {
    expect(isGeneratorLaunch({})).toBe(false);
    expect(isGeneratorLaunch({ MOTIR_GENERATION_REPORT_URL: '   ' })).toBe(false);
    expect(isGeneratorLaunch({ MOTIR_GENERATION_REPORT_URL: 'https://x/report' })).toBe(true);
  });

  it('reads every input, trimming all but the idea', () => {
    const env = {
      ...full(),
      MOTIR_GENERATION_IDEA: '  a loan tracker \n',
      MOTIR_GENERATION_USE_CASE: ' mvp ',
    };
    expect(readGeneratorInputs(env)).toEqual({
      idea: '  a loan tracker \n',
      useCase: 'mvp',
      repository: 'MOTIR_GENERATION_REPOSITORY-value',
      reportUrl: 'MOTIR_GENERATION_REPORT_URL-value',
      reportToken: 'MOTIR_GENERATION_REPORT_TOKEN-value',
      repoToken: 'MOTIR_GENERATION_REPO_TOKEN-value',
      gatewayBaseUrl: 'LLM_GATEWAY_BASE_URL-value',
      gatewayToken: 'LLM_GATEWAY_TOKEN-value',
    });
  });

  it('refuses with ONE message naming every missing or blank input', () => {
    const env = { ...full(), MOTIR_GENERATION_IDEA: ' ', LLM_GATEWAY_TOKEN: '' };
    delete (env as Record<string, string | undefined>).MOTIR_GENERATION_REPO_TOKEN;
    expect(missingGeneratorInputs(env)).toEqual([
      'MOTIR_GENERATION_IDEA',
      'MOTIR_GENERATION_REPO_TOKEN',
      'LLM_GATEWAY_TOKEN',
    ]);
    expect(() => readGeneratorInputs(env)).toThrow(
      'missing required generator input(s): MOTIR_GENERATION_IDEA, MOTIR_GENERATION_REPO_TOKEN, LLM_GATEWAY_TOKEN',
    );
  });
});

const fullChange = (): Record<string, string> =>
  Object.fromEntries(CHANGE_LAUNCH_INPUTS.map((name) => [name, `${name}-value`]));

describe('the change launch inputs', () => {
  it('adds exactly two inputs, and needs them in place of the idea', () => {
    expect([...CHANGE_INPUTS]).toEqual([
      'MOTIR_GENERATION_CHANGE_TEXT',
      'MOTIR_GENERATION_CHANGE_MANIFEST',
    ]);
    expect([...CHANGE_LAUNCH_INPUTS]).toEqual([
      ...CHANGE_INPUTS,
      ...GENERATOR_INPUTS.filter((name) => name !== 'MOTIR_GENERATION_IDEA'),
    ]);
  });

  it('is a change launch only when the change text is set and not blank', () => {
    expect(isChangeLaunch({})).toBe(false);
    expect(isChangeLaunch(full())).toBe(false);
    expect(isChangeLaunch({ MOTIR_GENERATION_CHANGE_TEXT: '  ' })).toBe(false);
    expect(isChangeLaunch({ MOTIR_GENERATION_CHANGE_TEXT: 'Add a fee.' })).toBe(true);
  });

  it('reads every input, keeping the change text and the manifest as sent', () => {
    const env = {
      ...fullChange(),
      MOTIR_GENERATION_CHANGE_TEXT: '  Add a fee. \n',
      MOTIR_GENERATION_CHANGE_MANIFEST: ' {"entities":[]} ',
      MOTIR_GENERATION_USE_CASE: ' mvp ',
      MOTIR_GENERATION_IDEA: 'ignored',
    };
    expect(readChangeInputs(env)).toEqual({
      changeText: '  Add a fee. \n',
      changeManifest: ' {"entities":[]} ',
      useCase: 'mvp',
      repository: 'MOTIR_GENERATION_REPOSITORY-value',
      reportUrl: 'MOTIR_GENERATION_REPORT_URL-value',
      reportToken: 'MOTIR_GENERATION_REPORT_TOKEN-value',
      repoToken: 'MOTIR_GENERATION_REPO_TOKEN-value',
      gatewayBaseUrl: 'LLM_GATEWAY_BASE_URL-value',
      gatewayToken: 'LLM_GATEWAY_TOKEN-value',
    });
  });

  it('refuses with ONE message naming every missing or blank change input, and never the idea', () => {
    const env = { ...fullChange(), MOTIR_GENERATION_CHANGE_MANIFEST: ' ', LLM_GATEWAY_TOKEN: '' };
    expect(missingChangeInputs(env)).toEqual([
      'MOTIR_GENERATION_CHANGE_MANIFEST',
      'LLM_GATEWAY_TOKEN',
    ]);
    expect(() => readChangeInputs(env)).toThrow(
      'missing required change input(s): MOTIR_GENERATION_CHANGE_MANIFEST, LLM_GATEWAY_TOKEN',
    );
  });

  it('leaves a first-build launch reading exactly as it did', () => {
    expect(missingGeneratorInputs(full())).toEqual([]);
    expect(missingGeneratorInputs(fullChange())).toEqual(['MOTIR_GENERATION_IDEA']);
  });
});

describe('the resume stage', () => {
  const change = (): Record<string, string> =>
    Object.fromEntries(CHANGE_LAUNCH_INPUTS.map((name) => [name, `${name}-value`]));

  it.each([
    ['a first build', () => readGeneratorInputs({ ...full(), [RESUME_STAGE_INPUT]: ' s ' })],
    ['a change', () => readChangeInputs({ ...change(), [RESUME_STAGE_INPUT]: ' s ' })],
  ])('is read for %s when the job sets it', (_label, read) => {
    expect(read().resumeStage).toBe('s');
  });

  it('is absent when unset or blank, and never a missing input', () => {
    expect(readGeneratorInputs(full())).not.toHaveProperty('resumeStage');
    expect(readChangeInputs({ ...change(), [RESUME_STAGE_INPUT]: ' ' })).not.toHaveProperty(
      'resumeStage',
    );
  });
});
