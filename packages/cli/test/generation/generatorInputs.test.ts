import { describe, expect, it } from 'vitest';
import {
  GENERATOR_INPUTS,
  isGeneratorLaunch,
  missingGeneratorInputs,
  readGeneratorInputs,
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
