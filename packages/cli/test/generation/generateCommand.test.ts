import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CliError } from '../../src/errors.js';
import { CHANGE_LAUNCH_INPUTS, GENERATOR_INPUTS } from '../../src/generation/generatorInputs.js';

const run = vi.fn();
vi.mock('../../src/generation/runGeneratorJob.js', () => ({ runGeneratorJob: run }));

const runChange = vi.fn();
vi.mock('../../src/generation/runChangeJob.js', () => ({ runChangeJob: runChange }));

const { generateCommand } = await import('../../src/commands/generate.js');

const full = (): NodeJS.ProcessEnv =>
  Object.fromEntries(GENERATOR_INPUTS.map((name) => [name, `${name}-v`]));

const fullChange = (): NodeJS.ProcessEnv =>
  Object.fromEntries(CHANGE_LAUNCH_INPUTS.map((name) => [name, `${name}-v`]));

afterEach(() => {
  run.mockReset();
  runChange.mockReset();
  process.exitCode = undefined;
});

describe('motir generate', () => {
  it('refuses outside a generator job, naming every missing variable', async () => {
    const env = full();
    delete env.MOTIR_GENERATION_IDEA;
    delete env.LLM_GATEWAY_TOKEN;
    const error = await generateCommand(env).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain('MOTIR_GENERATION_IDEA, LLM_GATEWAY_TOKEN');
    expect((error as CliError).exitCode).toBe(20);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs the job with the credential installed, sets the exit code and removes the state', async () => {
    const env = full();
    let stateDir = '';
    run.mockImplementation(async (deps: { workspace: string; log: (line: string) => void }) => {
      deps.log('hello');
      stateDir = env.GIT_CONFIG_GLOBAL!.replace(/\/gitconfig$/, '');
      expect(existsSync(stateDir)).toBe(true);
      expect(env.MOTIR_GENERATION_REPO_TOKEN).toBeUndefined();
      expect(deps.workspace).toBeTruthy();
      return 7;
    });
    await generateCommand(env);
    expect(process.exitCode).toBe(7);
    expect(existsSync(stateDir)).toBe(false);
  });

  it('removes the state when the run throws', async () => {
    const env = full();
    run.mockImplementation(async () => {
      throw new Error('boom');
    });
    await expect(generateCommand(env)).rejects.toThrow('boom');
    expect(existsSync(env.GIT_CONFIG_GLOBAL!.replace(/\/gitconfig$/, ''))).toBe(false);
  });
});

describe('motir generate in a change launch', () => {
  it('runs the change runtime, never the first build, with the credential installed', async () => {
    const env = fullChange();
    let stateDir = '';
    runChange.mockImplementation(
      async (deps: {
        workspace: string;
        inputs: { changeText: string };
        log: (line: string) => void;
      }) => {
        deps.log('hello');
        stateDir = env.GIT_CONFIG_GLOBAL!.replace(/\/gitconfig$/, '');
        expect(existsSync(stateDir)).toBe(true);
        expect(env.MOTIR_GENERATION_REPO_TOKEN).toBeUndefined();
        expect(deps.inputs.changeText).toBe('MOTIR_GENERATION_CHANGE_TEXT-v');
        expect(deps.workspace).toBeTruthy();
        return 0;
      },
    );
    await generateCommand(env);
    expect(runChange).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
    expect(existsSync(stateDir)).toBe(false);
  });

  it('refuses a change launch that lacks an input, naming every missing one and not the idea', async () => {
    const env = fullChange();
    delete env.MOTIR_GENERATION_CHANGE_MANIFEST;
    delete env.LLM_GATEWAY_BASE_URL;
    const error = await generateCommand(env).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain(
      'MOTIR_GENERATION_CHANGE_MANIFEST, LLM_GATEWAY_BASE_URL',
    );
    expect((error as CliError).message).not.toContain('MOTIR_GENERATION_IDEA');
    expect((error as CliError).exitCode).toBe(20);
    expect(runChange).not.toHaveBeenCalled();
  });

  it('removes the state when the change run throws', async () => {
    const env = fullChange();
    runChange.mockImplementation(async () => {
      throw new Error('boom');
    });
    await expect(generateCommand(env)).rejects.toThrow('boom');
    expect(existsSync(env.GIT_CONFIG_GLOBAL!.replace(/\/gitconfig$/, ''))).toBe(false);
  });
});
