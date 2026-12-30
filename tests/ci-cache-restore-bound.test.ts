import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// A STALLED CACHE RESTORE IS ENDED, AND THE JOB CARRIES ON AS IF IT HAD MISSED
// (MOTIR-13774).
//
// `actions/cache` bounds each part of a download at 10 minutes and the whole restore
// not at all, so one stalled restore held a Vitest shard for 74 minutes, until the
// job's own limit cancelled it with no test run. `.github/actions/cache` puts one
// wall-clock limit on it: `bound` starts the clock, `settle` stops it. The first
// describe holds that every restore sits between those two; the second RUNS their
// scripts around a stand-in for the restore process.

const ACTION = 'cache/action.yml';
const WRAPPER = './.github/actions/cache';
const BOUND = `${WRAPPER}/bound`;
const SETTLE = `${WRAPPER}/settle`;

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: unknown;
  with?: Record<string, string>;
  'continue-on-error'?: unknown;
}
interface Source {
  name: string;
  source: string;
}

function yamlFiles(dir: string): Source[] {
  const root = path.join(process.cwd(), '.github', dir);
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((name) => ({ name, source: readFileSync(path.join(root, name), 'utf8') }));
}

/** Every step in a workflow or a composite action. */
function stepsOf(source: string): Step[] {
  const file = parse(source) as {
    jobs?: Record<string, { steps?: Step[] }>;
    runs?: { steps?: Step[] };
  };
  return [
    ...(file.runs?.steps ?? []),
    ...Object.values(file.jobs ?? {}).flatMap((job) => job.steps ?? []),
  ];
}

/** `actions/cache` and `actions/cache/restore`, but not `actions/cache/save`. */
const restores = (step: Step): boolean => /^actions\/cache(\/restore)?@/.test(step.uses ?? '');

const unbounded = (files: Source[]): string[] =>
  files.flatMap(({ name, source }) =>
    stepsOf(source)
      .filter(restores)
      .map((step) => `${name}: ${step.name ?? step.uses}`),
  );

/**
 * What is wrong with the caches of a composite action. It cannot use the wrapper: the
 * runner evaluates a nested action's post step with the OUTER action's `inputs`, so
 * the wrapper's `path` is empty when it is time to save, and nothing is ever saved.
 */
const faults = (files: Source[]): string[] =>
  files.flatMap(({ name, source }) => {
    const steps = stepsOf(source);
    return steps.flatMap((step, i) => {
      const fault = (what: string) => [`${name}: ${step.name ?? step.uses} ${what}`];
      if (step.uses === WRAPPER) return fault('uses the wrapper, so it is never saved');
      if (!restores(step)) return [];
      const [before, after] = [steps[i - 1], steps[i + 1]];
      if (
        before?.uses !== BOUND ||
        before.with?.path !== step.with?.path ||
        before.with?.key !== step.with?.key
      )
        return fault('has no `bound` before it with its own path and key');
      if (
        !step.id ||
        after?.uses !== SETTLE ||
        after.with?.outcome !== `\${{ steps.${step.id}.outcome }}` ||
        after.with?.['cache-hit'] !== `\${{ steps.${step.id}.outputs.cache-hit }}`
      )
        return fault('has no `settle` after it reading its result');
      if (step['continue-on-error'] !== true) return fault('can fail the job');
      return [];
    });
  });

const load = (file: string) =>
  parse(readFileSync(path.join(process.cwd(), '.github/actions', file), 'utf8')) as {
    inputs: Record<string, { default?: string }>;
    runs: { steps: Step[] };
  };
const action = load(ACTION);
const bound = load('cache/bound/action.yml');
const settle = load('cache/settle/action.yml');

describe('every cache restore goes through the bounded action', () => {
  it('names a direct restore, and passes the bounded one and a save', () => {
    const job = (uses: string) => [
      { name: 'fixture.yml', source: JSON.stringify({ jobs: { a: { steps: [{ uses }] } } }) },
    ];
    expect(unbounded(job('actions/cache@v4'))).toEqual(['fixture.yml: actions/cache@v4']);
    expect(unbounded(job('actions/cache/restore@v4'))).toHaveLength(1);
    expect(unbounded(job('actions/cache/save@v4'))).toEqual([]);
    expect(unbounded(job('./.github/actions/cache'))).toEqual([]);
  });

  it('names what is wrong with a cache in a composite action', () => {
    const cached = { path: 'a', key: 'k' };
    const three = (): [Step, Step, Step] => [
      { uses: BOUND, with: { ...cached } },
      { id: 'r', uses: 'actions/cache@v4', with: { ...cached }, 'continue-on-error': true },
      {
        uses: SETTLE,
        with: {
          outcome: '${{ steps.r.outcome }}',
          'cache-hit': '${{ steps.r.outputs.cache-hit }}',
        },
      },
    ];
    const check = (steps: Step[]) =>
      faults([{ name: 'fixture.yml', source: JSON.stringify({ runs: { steps } }) }]).join();
    const [before, restore, after] = three();

    expect(check(three())).toBe('');
    expect(check([{ uses: WRAPPER, with: cached }])).toContain('never saved');
    expect(check([restore, after])).toContain('no `bound`');
    expect(check([{ ...before, with: { ...cached, path: 'b' } }, restore, after])).toContain(
      'no `bound`',
    );
    expect(check([before, restore])).toContain('no `settle`');
    expect(check([before, { ...restore, id: 'other' }, after])).toContain('no `settle`');
    expect(check([before, { ...restore, 'continue-on-error': false }, after])).toContain(
      'can fail the job',
    );
  });

  it('every composite action bounds its own `actions/cache`, and can save it', () => {
    const others = yamlFiles('actions').filter(({ name }) => name !== ACTION);
    expect(others.flatMap(({ source }) => stepsOf(source).filter(restores))).not.toHaveLength(0);
    expect(faults(others)).toEqual([]);
  });

  it('no workflow restores a cache directly', () => {
    expect(unbounded(yamlFiles('workflows')), 'use ./.github/actions/cache instead').toEqual([]);
  });

  it('gives up within a few minutes, and never fails the job over a cache', () => {
    const limit = Number(bound.inputs['timeout-seconds']?.default);
    expect(limit).toBeGreaterThanOrEqual(60);
    expect(limit).toBeLessThanOrEqual(180);
    const direct = action.runs.steps.filter(restores);
    expect(direct).toHaveLength(2);
    for (const step of direct) expect(step['continue-on-error']).toBe(true);
  });
});

// The scripts read /proc, as the Linux runners they are written for have it.
describe.runIf(process.platform === 'linux')('the bounded action, run', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  const at = (...parts: string[]): string => path.join(dir, ...parts);

  const script = (name: string): string => {
    const steps = [...bound.runs.steps, ...settle.runs.steps];
    const run = steps.find((step) => step.name === name)?.run;
    if (!run) throw new Error(`no step "${name}" in cache/bound or cache/settle`);
    return run;
  };

  /** One `run:` step as the runner runs it, returning what it printed. */
  const step = (name: string, extra: Record<string, string>): string =>
    execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script(name)], {
      cwd: dir,
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 20_000,
    });

  /**
   * The restore process: found by its path, like the real one. It half-writes
   * `node_modules`, and when it stalls it leaves a child that goes on writing there,
   * as `tar` would.
   */
  function restore(kind: string, stalls: boolean) {
    const file = at('_actions/actions/cache/v4/dist', kind, 'index.js');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `const fs = require('fs');
       fs.mkdirSync('node_modules/half', { recursive: true });
       fs.appendFileSync(process.env.GITHUB_STATE, 'CACHE_KEY=' + process.env.INPUT_KEY + '\\n');
       if (${stalls}) {
         const child = require('child_process').spawn('bash', ['-c',
           'while sleep 0.05; do mkdir -p node_modules; date > node_modules/late; done']);
         fs.writeFileSync('child.pid', String(child.pid));
         setInterval(() => {}, 1000);
       }`,
    );
    return new Promise<string>((resolve) => {
      spawn(process.execPath, [file], { cwd: dir, env, stdio: 'ignore' }).on('close', (code) =>
        resolve(code === 0 ? 'success' : 'failure'),
      );
    });
  }

  /** The whole action: arm, restore, settle. */
  async function cache(opts: { limit: string; stalls: boolean; kind?: string; paths?: string }) {
    step('Bound the cache restore', {
      CACHE_PATHS: opts.paths ?? 'node_modules',
      CACHE_KEY: 'the-key',
      LIMIT_SECONDS: opts.limit,
    });
    const outcome = await restore(opts.kind ?? 'restore', opts.stalls);
    const log = step('Settle the cache restore', {
      OUTCOME: outcome,
      CACHE_HIT: outcome === 'success' ? 'true' : '',
    });
    return { outcome, log, output: readFileSync(at('output'), 'utf8') };
  }

  /** Running, and not merely waiting to be reaped. */
  const alive = (pid: string): boolean => {
    const status = `/proc/${pid}/status`;
    return existsSync(status) && !/^State:\s+Z/m.test(readFileSync(status, 'utf8'));
  };
  /** `kill` returns before the process is gone, so wait for it, within a bound. */
  const expectGone = (pid: string) =>
    expect
      .poll(() => alive(pid), { timeout: 5_000, message: `process ${pid} still running` })
      .toBe(false);
  const watchdog = (): string => readFileSync(at('temp/bounded-cache/pid'), 'utf8').trim();

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bounded-cache-'));
    mkdirSync(at('temp'));
    for (const file of ['output', 'state']) writeFileSync(at(file), '');
    env = {
      ...process.env,
      HOME: at('home'),
      RUNNER_TEMP: at('temp'),
      GITHUB_OUTPUT: at('output'),
      GITHUB_STATE: at('state'),
      INPUT_KEY: 'the-key',
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each(['restore', 'restore-only'])(
    'ends a stalled %s, reports a miss and removes what it wrote',
    async (kind) => {
      const { outcome, log, output } = await cache({ limit: '1', stalls: true, kind });
      expect(outcome).toBe('failure');
      expect(output).toBe('cache-hit=\n');
      expect(log).toContain('::warning::the cache restore of the-key had not finished after 1s');
      await expectGone(readFileSync(at('child.pid'), 'utf8'));
      expect(existsSync(at('node_modules'))).toBe(false);
      await expectGone(watchdog());
    },
    30_000,
  );

  it('tells the post step not to save after a stall', async () => {
    await cache({ limit: '1', stalls: true });
    // `actions/cache` skips its save when the restored key equals the primary key.
    expect(readFileSync(at('state'), 'utf8')).toBe('CACHE_KEY=the-key\nCACHE_RESULT=the-key\n');
  }, 30_000);

  it('passes a healthy restore through and stops its own timer', async () => {
    const { log, output } = await cache({ limit: '600', stalls: false });
    expect(output).toBe('cache-hit=true\n');
    expect(log).toBe('');
    expect(statSync(at('node_modules/half')).isDirectory()).toBe(true);
    expect(readFileSync(at('state'), 'utf8')).toBe('CACHE_KEY=the-key\n');
    await expectGone(watchdog());
  }, 30_000);

  it('keeps a link that belongs to a tree already in place, and expands ~', async () => {
    mkdirSync(at('node_modules/@prisma'), { recursive: true });
    writeFileSync(at('node_modules/kept'), '');
    symlinkSync('../.pnpm/client', at('node_modules/@prisma/client'));
    mkdirSync(at('home/.cache/partial'), { recursive: true });

    await cache({
      limit: '1',
      stalls: true,
      paths: 'node_modules/.prisma\nnode_modules/@prisma/client\n~/.cache/partial\n',
    });
    expect(existsSync(at('node_modules/kept'))).toBe(true);
    expect(lstatSync(at('node_modules/@prisma/client')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(at('node_modules/@prisma/client'))).toBe('../.pnpm/client');
    expect(existsSync(at('home/.cache/partial'))).toBe(false);
  }, 30_000);

  it('treats a restore that failed by itself as a miss too', () => {
    mkdirSync(at('node_modules/half'), { recursive: true });
    step('Bound the cache restore', {
      CACHE_PATHS: 'node_modules',
      CACHE_KEY: 'the-key',
      LIMIT_SECONDS: '600',
    });
    const log = step('Settle the cache restore', {
      OUTCOME: 'failure',
      CACHE_HIT: '',
    });
    expect(log).toContain('::warning::the cache restore of the-key failed');
    expect(readFileSync(at('output'), 'utf8')).toBe('cache-hit=\n');
    expect(existsSync(at('node_modules'))).toBe(false);
  }, 30_000);
});
