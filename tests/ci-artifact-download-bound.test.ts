import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// A STALLED ARTIFACT DOWNLOAD IS ENDED AND TRIED AGAIN (MOTIR-13821).
//
// `actions/download-artifact` has no limit on the whole download, so one that stopped
// held an E2E job for 42 minutes, until the job's own limit cancelled it with no test
// run. `.github/actions/download-artifact` bounds each of three attempts. The second
// describe RUNS that action as the runner would: its steps in order, their conditions
// and inputs read from the file, with a stand-in for the download process.

const ACTIONS = path.join(process.cwd(), '.github/actions');
const WRAPPER = './.github/actions/download-artifact';
const DOWNLOAD = /^actions\/download-artifact@/;

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
  'continue-on-error'?: unknown;
}
interface Action {
  inputs: Record<string, { default?: string }>;
  outputs?: Record<string, { value: string }>;
  runs: { steps: Step[] };
}

const load = (file: string) => parse(readFileSync(path.join(ACTIONS, file), 'utf8')) as Action;
const action = load('download-artifact/action.yml');

describe('the build artifact is downloaded through the bounded action', () => {
  it('no other composite action downloads an artifact directly', () => {
    const direct = readdirSync(ACTIONS, { recursive: true, encoding: 'utf8' })
      .filter((file) => /action\.ya?ml$/.test(file) && file !== 'download-artifact/action.yml')
      .filter((file) => load(file).runs.steps.some((step) => DOWNLOAD.test(step.uses ?? '')));
    expect(direct, `use ${WRAPPER} instead`).toEqual([]);
  });

  it('e2e-setup downloads `.next` through it', () => {
    const step = load('e2e-setup/action.yml').runs.steps.find(({ uses }) => uses === WRAPPER);
    expect(step?.with).toEqual({ name: '${{ inputs.next-build-artifact }}', path: '.next' });
    expect(step?.if).toBe("inputs.next-build == 'download'");
  });

  it('leaves a slow download alone, and gives up well inside an E2E job', () => {
    const limit = Number(action.inputs['timeout-seconds']?.default);
    // The slowest healthy download measured took 303 s.
    expect(limit).toBeGreaterThanOrEqual(450);
    const ci = parse(
      readFileSync(path.join(process.cwd(), '.github/workflows/ci.yml'), 'utf8'),
    ) as { jobs: Record<string, { 'timeout-minutes': number }> };
    const attempts = action.runs.steps.filter((step) => DOWNLOAD.test(step.uses ?? ''));
    expect(attempts).toHaveLength(3);
    expect((attempts.length * limit) / 60).toBeLessThanOrEqual(
      ci.jobs['e2e']!['timeout-minutes'] - 15,
    );
  });
});

// The scripts read /proc, as the Linux runners they are written for have it.
describe.runIf(process.platform === 'linux')('the bounded download, run', () => {
  let dir: string;
  let log: string;
  let attempts: number;
  const at = (...parts: string[]): string => path.join(dir, ...parts);

  type Scope = { inputs: Record<string, string>; steps: Record<string, Record<string, string>> };

  /** `inputs.a`, `steps.b.outcome` and `steps.b.outputs.c`: all this action uses. */
  const valueOf = (expression: string, { inputs, steps }: Scope): string => {
    const [root, first = '', ...rest] = expression.trim().split('.');
    const value = root === 'inputs' ? inputs[first] : (steps[first]?.[rest.at(-1) ?? ''] ?? '');
    if (value === undefined) throw new Error(`cannot resolve ${expression}`);
    return value;
  };
  const fill = (text: string, scope: Scope) =>
    text.replace(/\$\{\{(.+?)\}\}/g, (_, expression: string) => valueOf(expression, scope));
  const holds = (condition: string, scope: Scope): boolean =>
    condition.split('&&').every((part) => {
      const match = /^(\S+) != '(.*)'$/.exec(part.trim());
      if (!match) throw new Error(`cannot evaluate ${part}`);
      return valueOf(match[1]!, scope) !== match[2];
    });
  const filled = (values: Record<string, string> = {}, scope: Scope) =>
    Object.fromEntries(Object.entries(values).map(([k, v]) => [k, fill(v, scope)]));

  /**
   * The download process: found by its path, like the real one. It half-writes the
   * directory, then finishes, fails or stalls.
   */
  function download(kind: string, target: string) {
    const file = at('_actions/actions/download-artifact/v7/dist/index.js');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `const fs = require('fs');
       fs.mkdirSync('${target}', { recursive: true });
       fs.writeFileSync('${target}/part-${attempts}', '');
       if ('${kind}' === 'stalls') setInterval(() => {}, 1000);
       if ('${kind}' === 'fails') process.exit(1);`,
    );
    return new Promise<string>((resolve) => {
      spawn(process.execPath, [file], { cwd: dir, stdio: 'ignore' }).on('close', (code) =>
        resolve(code === 0 ? 'success' : 'failure'),
      );
    });
  }

  /** One composite action, as the runner runs it. Answers its outcome and outputs. */
  async function run(
    { inputs: declared, outputs, runs }: Action,
    given: Record<string, string>,
    kinds: string[],
  ): Promise<Record<string, string>> {
    const defaults = Object.entries(declared).map(([key, input]) => [key, input.default ?? '']);
    const scope: Scope = { inputs: { ...Object.fromEntries(defaults), ...given }, steps: {} };
    for (const step of runs.steps) {
      if (step.if && !holds(step.if, scope)) continue;
      const inputs = filled(step.with, scope);
      let result: Record<string, string>;
      if (step.run) {
        writeFileSync(at('output'), '');
        const { status, stdout } = spawnSync(
          'bash',
          ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run],
          {
            cwd: dir,
            env: {
              ...process.env,
              ...filled(step.env, scope),
              RUNNER_TEMP: at('temp'),
              GITHUB_OUTPUT: at('output'),
            },
            encoding: 'utf8',
            timeout: 20_000,
          },
        );
        log += stdout;
        const written = readFileSync(at('output'), 'utf8').split('\n').filter(Boolean);
        result = {
          ...Object.fromEntries(written.map((line) => line.split('='))),
          outcome: status === 0 ? 'success' : 'failure',
        };
      } else if (DOWNLOAD.test(step.uses ?? '')) {
        expect(inputs['name']).toBe('the-artifact');
        attempts += 1;
        result = { outcome: await download(kinds[attempts - 1]!, inputs['path']!) };
      } else {
        const nested = load(path.join(step.uses!.replace('./.github/actions/', ''), 'action.yml'));
        result = await run(nested, inputs, kinds);
      }
      if (step.id) scope.steps[step.id] = result;
      if (result['outcome'] !== 'success' && step['continue-on-error'] !== true) {
        return { outcome: 'failure' };
      }
    }
    const values = Object.entries(outputs ?? {}).map(([key, { value }]) => [key, value]);
    return { ...filled(Object.fromEntries(values), scope), outcome: 'success' };
  }

  const bounded = (limit: string, ...kinds: string[]) =>
    run(action, { name: 'the-artifact', path: '.next', 'timeout-seconds': limit }, kinds);

  /** Running, and not merely waiting to be reaped. */
  const alive = (pid: string): boolean => {
    const status = `/proc/${pid}/status`;
    return existsSync(status) && !/^State:\s+Z/m.test(readFileSync(status, 'utf8'));
  };
  /** `kill` returns before the process is gone, so wait for it, within a bound. */
  const expectTimerGone = () => {
    const pid = readFileSync(at('temp/bounded-download/pid'), 'utf8').trim();
    return expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bounded-download-'));
    mkdirSync(at('temp'));
    log = '';
    attempts = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('passes a healthy download through and stops its own timer', async () => {
    expect((await bounded('600', 'finishes'))['outcome']).toBe('success');
    expect(attempts).toBe(1);
    expect(log).toBe('');
    expect(readdirSync(at('.next'))).toEqual(['part-1']);
    await expectTimerGone();
  }, 30_000);

  it('ends a stalled download, removes what it wrote and tries again', async () => {
    expect((await bounded('2', 'stalls', 'finishes'))['outcome']).toBe('success');
    expect(attempts).toBe(2);
    expect(log).toContain(
      '::warning::the download of the artifact the-artifact had not finished after 2s and was ended on attempt 1; trying again',
    );
    expect(readdirSync(at('.next'))).toEqual(['part-2']);
    await expectTimerGone();
  }, 30_000);

  it('tries again after a download that failed by itself, up to the last attempt', async () => {
    expect((await bounded('600', 'fails', 'fails', 'finishes'))['outcome']).toBe('success');
    expect(attempts).toBe(3);
    expect(log).toContain('::warning::the download of the artifact the-artifact failed on attempt');
    expect(readdirSync(at('.next'))).toEqual(['part-3']);
  }, 30_000);

  it('fails the job, naming the artifact, when every attempt stalls', async () => {
    expect((await bounded('1', 'stalls', 'stalls', 'stalls'))['outcome']).toBe('failure');
    expect(attempts).toBe(3);
    expect(log).toContain(
      '::error::the download of the artifact the-artifact had not finished after 1s and was ended on attempt 3, the last one',
    );
    expect(existsSync(at('.next'))).toBe(false);
  }, 30_000);
});
