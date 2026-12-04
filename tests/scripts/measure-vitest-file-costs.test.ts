import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildCostTable,
  completeLegJobs,
  mergeRunLegs,
  parseLegLog,
  renderCostsJson,
  rewriteProvenanceComment,
  type CiJob,
} from '../../scripts/ci/vitestFileCosts';
import {
  COSTS_JSON,
  SHARD_PLAN,
  isServerError,
  parseArgs,
  refresh,
  type Io,
} from '../../scripts/ci/measure-vitest-file-costs';

// MOTIR-12526 — the Vitest leg cost table is regenerated from CI logs, so the
// properties that make it a MEASUREMENT are pinned here: a run counts only when
// its whole matrix is green, only the collect step's lines are read, a log the
// parser does not fully understand is refused rather than half-read, and the
// committed table still names the runs it came from.

const T = '2026-12-03T22:56:59.0524603Z';

function legLog(lines: readonly string[], opts: { tail?: readonly string[] } = {}): string {
  return [
    `${T} ##[group]Run pnpm install --frozen-lockfile`,
    `${T}  ✓ tests/not-in-the-collect-step.test.ts (1 test) 999ms`,
    `${T} ##[group]Run pnpm vitest run --config vitest.collect.config.ts --shard=1/20 --reporter=default`,
    ...lines.map((l) => `${T} ${l}`),
    ...(opts.tail ?? []),
  ].join('\n');
}

function job(name: string, conclusion: string | null, databaseId = 1): CiJob {
  return { name, conclusion, databaseId };
}

describe('completeLegJobs — which runs count as a measurement', () => {
  it('returns every leg, in order, when the whole matrix concluded success', () => {
    const jobs = [
      job('Vitest (2/3)', 'success', 12),
      job('Lint + Prettier', 'failure', 99),
      job('Vitest (1/3)', 'success', 11),
      job('Vitest (3/3)', 'success', 13),
    ];
    expect(completeLegJobs(jobs)).toEqual([
      { leg: 1, jobId: 11 },
      { leg: 2, jobId: 12 },
      { leg: 3, jobId: 13 },
    ]);
  });

  it('refuses a run with a skipped, cancelled or failed leg — its durations measure something else', () => {
    for (const conclusion of ['skipped', 'cancelled', 'failure', null]) {
      expect(
        completeLegJobs([job('Vitest (1/2)', 'success'), job('Vitest (2/2)', conclusion)]),
      ).toBeNull();
    }
  });

  it('refuses a run missing a leg, carrying a duplicate, mixing matrix sizes, or with no Vitest lane', () => {
    expect(
      completeLegJobs([job('Vitest (1/3)', 'success'), job('Vitest (2/3)', 'success')]),
    ).toBeNull();
    expect(
      completeLegJobs([job('Vitest (1/2)', 'success'), job('Vitest (1/2)', 'success')]),
    ).toBeNull();
    expect(
      completeLegJobs([job('Vitest (1/2)', 'success'), job('Vitest (2/3)', 'success')]),
    ).toBeNull();
    expect(completeLegJobs([job('Next.js build', 'success')])).toBeNull();
  });
});

describe('parseLegLog — reading one leg', () => {
  it('reads each passing file line of the collect step, in seconds, whatever the count shape or unit', () => {
    const reading = parseLegLog(
      legLog([
        ' ✓ tests/a.test.ts (53 tests) 68703ms',
        ' ✓ tests/dir/b.test.tsx (1 test) 113ms',
        ' ✓ tests/c.test.ts (12 tests | 3 skipped) 2.5s',
        ' Test Files  3 passed (3)',
        '    Duration  100.00s (transform 1.50s, setup 0.20s, import 6.00s, tests 71.32s, environment 0.50s)',
      ]),
    );
    expect([...reading.files]).toEqual([
      ['tests/a.test.ts', 68.703],
      ['tests/dir/b.test.tsx', 0.113],
      ['tests/c.test.ts', 2.5],
    ]);
    expect(reading.summaryFileCount).toBe(3);
    expect(reading.overheadSeconds).toBe(8);
  });

  it('stops at the next step — leg 1 runs the fleet suites a second time and must not be counted twice', () => {
    const reading = parseLegLog(
      legLog([' ✓ tests/a.test.ts (2 tests) 1000ms'], {
        tail: [`${T} ##[group]Run pnpm vitest run`, `${T}  ✓ tests/a.test.ts (2 tests) 5000ms`],
      }),
    );
    expect(reading.files.get('tests/a.test.ts')).toBe(1);
    expect(reading.files.has('tests/not-in-the-collect-step.test.ts')).toBe(false);
  });

  it('strips the colour codes GitHub keeps in a raw log', () => {
    const reading = parseLegLog(
      legLog([' \u001b[32m✓\u001b[39m tests/a.test.ts \u001b[2m(2 tests)\u001b[22m 400ms']),
    );
    expect(reading.files.get('tests/a.test.ts')).toBe(0.4);
    expect(reading.summaryFileCount).toBeNull();
    expect(reading.overheadSeconds).toBeNull();
  });

  it('refuses a log with no collect step rather than reading it as a leg that ran nothing', () => {
    expect(() => parseLegLog(`${T} ##[group]Run pnpm install`)).toThrow(
      /vitest\.collect\.config\.ts/,
    );
  });
});

describe('mergeRunLegs — one run', () => {
  const reading = (
    files: Array<[string, number]>,
    summaryFileCount: number | null = files.length,
    overheadSeconds: number | null = null,
  ) => ({ files: new Map(files), summaryFileCount, overheadSeconds });

  it('merges the legs into one per-file reading, overhead per file over the legs that timed it', () => {
    const merged = mergeRunLegs([
      {
        leg: 1,
        reading: reading(
          [
            ['tests/a.test.ts', 1],
            ['tests/c.test.ts', 1],
          ],
          2,
          9,
        ),
      },
      { leg: 2, reading: reading([['tests/b.test.ts', 2]], null) },
      { leg: 3, reading: reading([['tests/d.test.ts', 2]], 1, 3) },
    ]);
    expect(merged.overheadPerFile).toBe(4);
    expect([...merged.files].slice(0, 1)).toEqual([['tests/a.test.ts', 1]]);
    expect(
      mergeRunLegs([{ leg: 1, reading: reading([['tests/a.test.ts', 1]]) }]).overheadPerFile,
    ).toBeNull();
  });

  it('keeps each file under its own name', () => {
    const merged = mergeRunLegs([
      { leg: 1, reading: reading([['tests/a.test.ts', 1]]) },
      { leg: 2, reading: reading([['tests/b.test.ts', 2]], null) },
    ]).files;
    expect([...merged]).toEqual([
      ['tests/a.test.ts', 1],
      ['tests/b.test.ts', 2],
    ]);
  });

  it('refuses a leg whose summary counts more files than lines were read — an unrecognised line', () => {
    expect(() => mergeRunLegs([{ leg: 4, reading: reading([['tests/a.test.ts', 1]], 2) }])).toThrow(
      /leg 4: the summary says 2 files ran but 1 reporter lines were read/,
    );
  });

  it('refuses a file two legs both report — the partition double-ran it', () => {
    expect(() =>
      mergeRunLegs([
        { leg: 1, reading: reading([['tests/a.test.ts', 1]]) },
        { leg: 2, reading: reading([['tests/a.test.ts', 1]]) },
      ]),
    ).toThrow(/leg 2: tests\/a\.test\.ts was already reported/);
  });
});

describe('buildCostTable — several runs into one table', () => {
  const run = (entries: Array<[string, number]>, overheadPerFile: number | null = 8) => ({
    files: new Map(entries),
    overheadPerFile,
  });

  it("takes each file's median across the runs, keys sorted, to one decimal", () => {
    const table = buildCostTable(
      [
        run(
          [
            ['tests/b.test.ts', 10],
            ['tests/a.test.ts', 1.04],
          ],
          7.001,
        ),
        run(
          [
            ['tests/b.test.ts', 30],
            ['tests/a.test.ts', 1.04],
          ],
          9.2,
        ),
        run([['tests/b.test.ts', 12]], null),
      ],
      new Set(['tests/a.test.ts', 'tests/b.test.ts']),
    );
    expect(table.files).toEqual({ 'tests/a.test.ts': 1, 'tests/b.test.ts': 12 });
    expect(Object.keys(table.files)).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
    expect(table.defaultSeconds).toBe(6.5);
    expect(table.overheadSeconds).toBe(8.1);
  });

  it('drops a file that no longer exists in the checkout', () => {
    const table = buildCostTable(
      [
        run([
          ['tests/gone.test.ts', 50],
          ['tests/a.test.ts', 2],
        ]),
      ],
      new Set(['tests/a.test.ts']),
    );
    expect(table.files).toEqual({ 'tests/a.test.ts': 2 });
  });

  it('refuses to build from no runs, or from runs that measured nothing that still exists', () => {
    expect(() => buildCostTable([], new Set())).toThrow(/no runs/);
    expect(() => buildCostTable([run([['tests/gone.test.ts', 1]])], new Set())).toThrow(
      /none of the measured files/,
    );
    expect(() =>
      buildCostTable([run([['tests/a.test.ts', 1]], null)], new Set(['tests/a.test.ts'])),
    ).toThrow(/per-file overhead is unknown/);
  });
});

describe('the written files', () => {
  const table = { files: { 'tests/a.test.ts': 1.5 }, defaultSeconds: 1.5, overheadSeconds: 8.4 };
  const provenance = { runIds: [3, 2, 1], generatedOn: '2026-12-04' };

  it('renders the JSON with its provenance, stable and newline-terminated', () => {
    expect(JSON.parse(renderCostsJson(table, provenance))).toEqual({
      generatedBy: 'pnpm ci:vitest-costs',
      generatedOn: '2026-12-04',
      runIds: [3, 2, 1],
      defaultSeconds: 1.5,
      overheadSeconds: 8.4,
      files: { 'tests/a.test.ts': 1.5 },
    });
    expect(renderCostsJson(table, provenance).endsWith('}\n')).toBe(true);
    expect(renderCostsJson(table, provenance)).toContain('\n  "runIds": [3, 2, 1],\n');
  });

  it('rewrites only the lines between the provenance markers, and again idempotently', () => {
    const source = [
      '/**',
      ' * above',
      ' * <vitest-file-costs-provenance>',
      ' * stale line',
      ' * </vitest-file-costs-provenance>',
      ' * below',
      ' */',
    ].join('\n');
    const once = rewriteProvenanceComment(source, table, provenance);
    expect(once).toContain(
      ' * Generated 2026-12-04 by `pnpm ci:vitest-costs` from CI runs\n * 3, 2, 1:\n',
    );
    expect(once).not.toContain('stale line');
    expect(once.startsWith('/**\n * above\n')).toBe(true);
    expect(once.endsWith(' * </vitest-file-costs-provenance>\n * below\n */')).toBe(true);
    expect(rewriteProvenanceComment(once, table, provenance)).toBe(once);
  });

  it('refuses a source without the markers rather than appending a second block', () => {
    expect(() => rewriteProvenanceComment('/** no markers */', table, provenance)).toThrow(
      /markers are missing/,
    );
  });
});

describe('the committed table', () => {
  it("names the same runs in the JSON and in vitestShardPlan.ts's comment", () => {
    const json = JSON.parse(readFileSync('tests/helpers/vitestFileCosts.json', 'utf8')) as {
      generatedOn: string;
      runIds: number[];
      files: Record<string, number>;
      defaultSeconds: number;
      overheadSeconds: number;
    };
    const plan = readFileSync('tests/helpers/vitestShardPlan.ts', 'utf8');
    expect(json.runIds.length).toBeGreaterThan(0);
    // Re-rendering the committed file reproduces it byte for byte: nobody hand-edited
    // it, and the renderer's output is what Prettier keeps.
    expect(
      renderCostsJson(
        {
          files: json.files,
          defaultSeconds: json.defaultSeconds,
          overheadSeconds: json.overheadSeconds,
        },
        {
          runIds: json.runIds,
          generatedOn: json.generatedOn,
        },
      ),
    ).toBe(readFileSync('tests/helpers/vitestFileCosts.json', 'utf8'));
    expect(plan).toContain(` * ${json.runIds.join(', ')}:`);
    expect(plan).toContain(
      ` * ${Object.keys(json.files).length} files, default ${json.defaultSeconds}s, overhead ${json.overheadSeconds}s a file.`,
    );
  });
});

describe('refresh — the runner, against a fake gh', () => {
  type Answer = string | { stderr: string };
  const PLAN = ' * <vitest-file-costs-provenance>\n * </vitest-file-costs-provenance>\n';

  function fakeIo(
    answers: Record<string, Answer | Answer[]>,
    files = ['tests/a.test.ts', 'tests/b.test.ts'],
  ) {
    const calls: string[] = [];
    const written: Record<string, string> = {};
    const logs: string[] = [];
    const sleeps: number[] = [];
    const io: Io = {
      exec(args) {
        const key = args.join(' ');
        calls.push(key);
        const entry = Object.entries(answers).find(([prefix]) => key.startsWith(prefix));
        if (!entry) throw Object.assign(new Error(`unexpected gh ${key}`), { stderr: 'not found' });
        const list = entry[1];
        const answer = Array.isArray(list) ? (list.length > 1 ? list.shift() : list[0]) : list;
        if (typeof answer === 'string') return answer;
        throw Object.assign(new Error('gh failed'), answer);
      },
      sleep: (ms) => sleeps.push(ms),
      testFiles: () => files,
      read: () => PLAN,
      write: (path, content) => {
        written[path] = content;
      },
      log: (line) => logs.push(line),
      today: () => '2026-12-04',
    };
    return { io, calls, written, logs, sleeps };
  }

  const greenJobs = (base: number) =>
    JSON.stringify([
      { name: 'Vitest (1/2)', conclusion: 'success', databaseId: base + 1 },
      { name: 'Vitest (2/2)', conclusion: 'success', databaseId: base + 2 },
    ]);
  const log = (file: string, ms: number) =>
    legLog([
      ` ✓ ${file} (1 test) ${ms}ms`,
      ' Test Files  1 passed (1)',
      '    Duration  9.00s (transform 1.00s, setup 0.10s, import 5.00s, tests 3.00s, environment 2.00s)',
    ]);

  it('picks the newest complete green full-suite runs, skipping push runs, red matrices and 5xx runs', () => {
    const { io, written, logs, sleeps } = fakeIo({
      'run list': JSON.stringify([
        { databaseId: 9, event: 'push' },
        { databaseId: 8, event: 'pull_request' },
        { databaseId: 7, event: 'pull_request' },
        { databaseId: 6, event: 'merge_group' },
      ]),
      'run view 8 ': { stderr: 'HTTP 502: Server Error' },
      'run view 7 ': JSON.stringify([
        { name: 'Vitest (1/1)', conclusion: 'cancelled', databaseId: 70 },
      ]),
      'run view 6 ': greenJobs(60),
      'api --allow-escape-sequences repos/{owner}/{repo}/actions/jobs/61/logs': log(
        'tests/a.test.ts',
        3000,
      ),
      'api --allow-escape-sequences repos/{owner}/{repo}/actions/jobs/62/logs': log(
        'tests/gone.test.ts',
        9000,
      ),
    });
    refresh(['--last', '1'], io);
    expect(sleeps).toEqual([2000, 8000]);
    expect(logs).toContain('run 8: GitHub kept answering 5xx for its jobs — skipped');
    expect(JSON.parse(written[COSTS_JSON] as string)).toMatchObject({
      runIds: [6],
      files: { 'tests/a.test.ts': 3 },
      defaultSeconds: 3,
      overheadSeconds: 8,
    });
    expect(written[SHARD_PLAN]).toContain(' * 6:\n * 1 files, default 3s, overhead 8s a file.');
    expect(logs).toContain('run 6: 2 legs, 2 files, overhead 8.00s a file');
  });

  it('reads the runs it is named, retrying a 5xx log once it recovers', () => {
    const { io, written, sleeps } = fakeIo({
      'run view 5 ': greenJobs(50),
      'run view 4 ': greenJobs(40),
      'api --allow-escape-sequences repos/{owner}/{repo}/actions/jobs/51/logs': [
        { stderr: 'HTTP 503' },
        log('tests/a.test.ts', 1000),
      ],
      'api --allow-escape-sequences repos/{owner}/{repo}/actions/jobs/52/logs': log(
        'tests/b.test.ts',
        4000,
      ),
      'api --allow-escape-sequences repos/{owner}/{repo}/actions/jobs/41/logs': log(
        'tests/a.test.ts',
        3000,
      ),
      'api --allow-escape-sequences repos/{owner}/{repo}/actions/jobs/42/logs': log(
        'tests/b.test.ts',
        6000,
      ),
    });
    refresh(['--runs', '5,4'], io);
    expect(sleeps).toEqual([2000]);
    expect(JSON.parse(written[COSTS_JSON] as string).files).toEqual({
      'tests/a.test.ts': 2,
      'tests/b.test.ts': 5,
    });
  });

  it('refuses a named run that is not a complete green matrix, and a non-5xx gh failure', () => {
    const red = fakeIo({
      'run view 3 ': JSON.stringify([
        { name: 'Vitest (1/1)', conclusion: 'failure', databaseId: 1 },
      ]),
    });
    expect(() => refresh(['--runs', '3'], red.io)).toThrow(
      /run 3 is not a complete, green Vitest run/,
    );
    const broken = fakeIo({
      'run list': JSON.stringify([{ databaseId: 2, event: 'pull_request' }]),
      'run view 2 ': { stderr: 'HTTP 404' },
    });
    expect(() => refresh([], broken.io)).toThrow('gh failed');
    expect(broken.sleeps).toEqual([]);
  });

  it('refuses when too few qualifying runs are found', () => {
    const { io } = fakeIo({ 'run list': JSON.stringify([{ databaseId: 1, event: 'push' }]) });
    expect(() => refresh(['--last', '2'], io)).toThrow(
      /found 0 complete green runs in the last 60, wanted 2/,
    );
  });

  it('parses its arguments strictly', () => {
    expect(parseArgs([])).toEqual({ runIds: null, last: 3 });
    expect(parseArgs(['--runs', '1, 2'])).toEqual({ runIds: [1, 2], last: 3 });
    expect(() => parseArgs(['--runs', 'x'])).toThrow(/--runs takes CI run ids/);
    expect(() => parseArgs(['--last', '0'])).toThrow(/--last takes a positive whole number/);
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown argument --bogus/);
    expect(() => parseArgs(['--runs'])).toThrow(/unknown argument --runs/);
  });

  it('tells a GitHub 5xx from any other failure', () => {
    expect(isServerError({ stderr: 'HTTP 502: Server Error' })).toBe(true);
    expect(isServerError({ stderr: 'HTTP 404' })).toBe(false);
    expect(isServerError(new Error('x'))).toBe(false);
    expect(isServerError(null)).toBe(false);
  });
});
