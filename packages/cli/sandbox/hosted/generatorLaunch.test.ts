import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHANGE_LAUNCH_INPUTS,
  cliArgs,
  GENERATOR_INPUTS,
  isChangeLaunch,
  isGeneratorLaunch,
  readLaunch,
  REQUIRED_INPUTS,
  SETUP_FAILED,
} from './entrypoint.js';

// The launcher's GENERATOR mode (MOTIR-13159): input validation, the spawn arguments,
// the stop signal, and the dispatch-run behaviour it leaves untouched.

const ENTRYPOINT = join(dirname(fileURLToPath(import.meta.url)), 'entrypoint.ts');
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const generatorEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(GENERATOR_INPUTS.map((name) => [name, `${name}-v`])),
  ...extra,
});

function launch(
  env: NodeJS.ProcessEnv,
  bin?: string,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRYPOINT], {
      env: { PATH: process.env.PATH ?? '', ...(bin ? { MOTIR_CLI_BIN: bin } : {}), ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

function fakeCli(body: string): { bin: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gl-'));
  dirs.push(dir);
  const bin = join(dir, 'motir');
  const log = join(dir, 'args.txt');
  writeFileSync(
    bin,
    `#!/bin/sh\necho "$@" > '${log}'\nenv | grep MOTIR_GENERATION_IDEA >> '${log}'\n${body}\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, log };
}

describe('generator launch detection and validation', () => {
  it('is recognised from the report URL alone, with no mode variable', () => {
    expect(isGeneratorLaunch({})).toBe(false);
    expect(isGeneratorLaunch({ MOTIR_GENERATION_REPORT_URL: ' ' })).toBe(false);
    expect(isGeneratorLaunch(generatorEnv())).toBe(true);
  });

  it('requires exactly the eight generator inputs', () => {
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

  it('spawns `motir generate` for a complete generator launch', () => {
    expect(cliArgs(readLaunch(generatorEnv()))).toEqual(['generate']);
  });

  it('names EVERY missing generator input in one message instead of the dispatch-run inputs', () => {
    const env = generatorEnv();
    delete env.MOTIR_GENERATION_IDEA;
    delete env.LLM_GATEWAY_TOKEN;
    expect(() => readLaunch(env)).toThrow(
      'missing required generator input(s): MOTIR_GENERATION_IDEA, LLM_GATEWAY_TOKEN',
    );
  });
});

const changeEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(CHANGE_LAUNCH_INPUTS.map((name) => [name, `${name}-v`])),
  ...extra,
});

describe('a change launch', () => {
  it('is a generator launch whose change text is set, validated against its own list', () => {
    expect(isChangeLaunch(generatorEnv())).toBe(false);
    expect(isChangeLaunch(generatorEnv({ MOTIR_GENERATION_CHANGE_TEXT: ' ' }))).toBe(false);
    expect(isChangeLaunch(changeEnv())).toBe(true);
    expect([...CHANGE_LAUNCH_INPUTS]).toEqual([
      'MOTIR_GENERATION_CHANGE_TEXT',
      'MOTIR_GENERATION_CHANGE_MANIFEST',
      ...GENERATOR_INPUTS.filter((name) => name !== 'MOTIR_GENERATION_IDEA'),
    ]);
  });

  it('keeps the launcher list in step with the CLI list', async () => {
    const cli = await import('../../src/generation/generatorInputs.js');
    expect([...CHANGE_LAUNCH_INPUTS]).toEqual([...cli.CHANGE_LAUNCH_INPUTS]);
  });

  it('spawns `motir generate` for a complete change launch, with no idea', () => {
    expect(cliArgs(readLaunch(changeEnv()))).toEqual(['generate']);
  });

  it('names EVERY missing change input in one message, and never the idea', () => {
    const env = changeEnv();
    delete env.MOTIR_GENERATION_CHANGE_MANIFEST;
    delete env.LLM_GATEWAY_TOKEN;
    expect(() => readLaunch(env)).toThrow(
      'missing required change input(s): MOTIR_GENERATION_CHANGE_MANIFEST, LLM_GATEWAY_TOKEN',
    );
  });

  it('exits 20 naming the missing change inputs, and starts nothing', async () => {
    const { bin, log } = fakeCli('exit 0');
    const env = changeEnv();
    delete env.MOTIR_GENERATION_CHANGE_MANIFEST;
    const { code, stderr } = await launch(env, bin);
    expect(code).toBe(SETUP_FAILED);
    expect(stderr).toContain('MOTIR_GENERATION_CHANGE_MANIFEST');
    expect(stderr).not.toContain('MOTIR_GENERATION_IDEA');
    expect(() => readFileSync(log)).toThrow();
  });
});

describe('the dispatch-run launch is unchanged', () => {
  it('still refuses a boot with no generator input exactly as before', () => {
    expect(() => readLaunch({})).toThrow(
      `missing required input(s): ${REQUIRED_INPUTS.join(', ')}`,
    );
  });
});

describe('the launcher process in generator mode', () => {
  it('exits 20 naming the missing inputs, and starts nothing', async () => {
    const { bin, log } = fakeCli('exit 0');
    const env = generatorEnv();
    delete env.MOTIR_GENERATION_REPO_TOKEN;
    const { code, stderr } = await launch(env, bin);
    expect(code).toBe(SETUP_FAILED);
    expect(stderr).toContain('MOTIR_GENERATION_REPO_TOKEN');
    expect(() => readFileSync(log)).toThrow();
  });

  it('passes the environment through to `motir generate` and exits with its code', async () => {
    const { bin, log } = fakeCli('exit 7');
    const { code, stderr } = await launch(generatorEnv(), bin);
    expect(code).toBe(7);
    const seen = readFileSync(log, 'utf8');
    expect(seen).toContain('generate');
    expect(seen).toContain('MOTIR_GENERATION_IDEA=MOTIR_GENERATION_IDEA-v');
    expect(stderr).toContain('motir generate');
    expect(stderr).not.toContain('(run ');
  });

  it('forwards the container stop signal to the CLI and exits with the code it ends on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gl-'));
    dirs.push(dir);
    const bin = join(dir, 'motir');
    const ready = join(dir, 'ready');
    const heard = join(dir, 'heard');
    writeFileSync(
      bin,
      `#!/bin/sh\ntrap 'echo term > '"'${heard}'"'; exit 9' TERM\ntouch '${ready}'\nwhile :; do sleep 0.05; done\n`,
    );
    chmodSync(bin, 0o755);
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRYPOINT], {
      env: { PATH: process.env.PATH ?? '', MOTIR_CLI_BIN: bin, ...generatorEnv() },
      stdio: 'ignore',
    });
    const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
    for (let waited = 0; !existsSync(ready) && waited < 100; waited++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    child.kill('SIGTERM');
    expect(await closed).toBe(9);
    expect(readFileSync(heard, 'utf8')).toBe('term\n');
  });
});
