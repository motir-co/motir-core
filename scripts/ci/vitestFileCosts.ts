/**
 * The decisions behind the Vitest leg cost table (MOTIR-12526) — which CI runs
 * count as a measurement, how a leg's log becomes per-file seconds, how several
 * runs become one table, and how the table and its provenance are written.
 *
 * Pure: no network, no file system. `scripts/ci/measure-vitest-file-costs.ts` does
 * the I/O (asks `gh` for the runs and the logs, reads and writes the two files)
 * and calls these; `tests/scripts/measure-vitest-file-costs.test.ts` covers them.
 *
 * WHAT IS MEASURED. Each Vitest leg's `vitest run --config vitest.collect.config.ts`
 * step prints one default-reporter line per test file:
 *
 *   2026-12-03T22:56:59.0524603Z  ✓ tests/projectRepos/projectRepoTakeoverService.test.ts (53 tests) 68703ms
 *
 * The duration is the file's in-file test time, hooks included (Vitest attributes
 * a `beforeEach` truncate and seed to the test it runs for), and not its import
 * or environment setup — the same reading the October table took by hand. That
 * excluded per-file cost is `PER_FILE_OVERHEAD_SECONDS`'s, which is read from the
 * same logs: each leg's `Duration` summary, import + transform + environment over
 * the files the leg ran.
 */

/** The matrix job name of one Vitest leg, e.g. `Vitest (5/20)`. */
const LEG_JOB_NAME = /^Vitest \((\d+)\/(\d+)\)$/;

/**
 * The step whose reporter lines are the measurement. Leg 1 runs a SECOND
 * `pnpm vitest run` afterwards (the fleet suites in the management credential's
 * key-pair mode, `ci.yml`), which prints those files again with different
 * timings; reading every `✓` line in the log would count them twice.
 */
const COLLECT_STEP_START = /##\[group\]Run pnpm vitest run --config vitest\.collect\.config\.ts\b/;

/** Any later step's header — where the collect step's output ends. */
const STEP_START = /##\[group\]Run /;

/**
 * A passing file's reporter line. GitHub prefixes every log line with an
 * ISO timestamp; the counts read `(1 test)`, `(53 tests)` or
 * `(12 tests | 3 skipped)`; the duration is in `ms` or, for long files, `s`.
 */
const FILE_LINE =
  /^\S+\s+✓ (tests\/\S+\.test\.tsx?) \(\d+ tests?(?: \| [^)]*)?\) (\d+(?:\.\d+)?)(ms|s)\s*$/;

/** The summary line that says how many files the step ran: `Test Files  211 passed (211)`. */
const FILES_SUMMARY = /Test Files\s+(\d+) passed \((\d+)\)/;

/**
 * The step's timing summary:
 * `Duration  1671.50s (transform 95.20s, setup 9.76s, import 1865.37s, tests 2389.42s, environment 25.44s)`.
 * Vitest reports import, transform and environment per LEG, never per file.
 */
const DURATION_SUMMARY =
  /Duration\s+\S+ \(transform ([\d.]+)s, setup [\d.]+s, import ([\d.]+)s, tests [\d.]+s, environment ([\d.]+)s\)/;

/** Strip the terminal colour codes GitHub's raw log keeps. */
const ANSI = /\u001b\[[0-9;]*m/g;

export interface CiJob {
  name: string;
  conclusion: string | null;
  databaseId: number;
}

export interface LegJob {
  leg: number;
  jobId: number;
}

/**
 * The run's Vitest legs, when — and only when — the run is a complete, green
 * full-suite measurement: every leg of the matrix is present and concluded
 * `success`.
 *
 * A skipped leg (a docs-only diff skips the lane), a cancelled one (fail-fast in
 * the merge queue) or a failed one still reports durations, and those durations
 * measure something other than the work. One such leg drags its files' costs
 * toward zero, which under-charges them in the packer — the imbalance the table
 * exists to remove. So a run is all or nothing.
 */
export function completeLegJobs(jobs: readonly CiJob[]): LegJob[] | null {
  const legs: LegJob[] = [];
  let legCount: number | null = null;
  for (const job of jobs) {
    const match = LEG_JOB_NAME.exec(job.name);
    if (!match) continue;
    const of = Number(match[2]);
    if (legCount !== null && legCount !== of) return null;
    legCount = of;
    if (job.conclusion !== 'success') return null;
    legs.push({ leg: Number(match[1]), jobId: job.databaseId });
  }
  if (legCount === null || legs.length !== legCount) return null;
  const seen = new Set(legs.map((l) => l.leg));
  if (seen.size !== legCount) return null;
  return legs.sort((a, b) => a.leg - b.leg);
}

export interface LegLogReading {
  /** Seconds of in-file test time, per test file. */
  files: Map<string, number>;
  /** What the step's own summary says it ran, or `null` when it printed none. */
  summaryFileCount: number | null;
  /** The leg's import + transform + environment seconds, or `null` when it printed no timing summary. */
  overheadSeconds: number | null;
}

/**
 * Read one leg's raw job log into per-file seconds, from the collect step only.
 * Throws when the log holds no collect step: that is a log this script does not
 * understand, and a table built from it would be silently empty for the leg.
 */
export function parseLegLog(rawLog: string): LegLogReading {
  const lines = rawLog.replace(ANSI, '').split(/\r?\n/);
  const start = lines.findIndex((line) => COLLECT_STEP_START.test(line));
  if (start === -1) {
    throw new Error('no `vitest run --config vitest.collect.config.ts` step in this log');
  }
  const files = new Map<string, number>();
  let summaryFileCount: number | null = null;
  let overheadSeconds: number | null = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] as string;
    if (STEP_START.test(line)) break;
    const file = FILE_LINE.exec(line);
    if (file) {
      const value = Number(file[2]);
      files.set(file[1] as string, file[3] === 's' ? value : value / 1000);
      continue;
    }
    const summary = FILES_SUMMARY.exec(line);
    if (summary) {
      summaryFileCount = Number(summary[2]);
      continue;
    }
    const timing = DURATION_SUMMARY.exec(line);
    if (timing) overheadSeconds = Number(timing[1]) + Number(timing[2]) + Number(timing[3]);
  }
  return { files, summaryFileCount, overheadSeconds };
}

/**
 * Merge a run's legs into one per-file reading. Every leg must account for
 * every file its own summary says it ran — a mismatch means the reporter wrote a
 * line this parser does not recognise, and the file would fall back to the
 * default cost unnoticed. And a file may run on one leg only: two legs reporting
 * the same file means the partition double-ran it, which is a defect in the
 * plan, not a measurement.
 */
export interface RunReading {
  /** Seconds of in-file test time, per test file. */
  files: Map<string, number>;
  /** The run's import + transform + environment seconds per file, over every leg that printed its timing. */
  overheadPerFile: number | null;
}

export function mergeRunLegs(
  legs: ReadonlyArray<{ leg: number; reading: LegLogReading }>,
): RunReading {
  const merged = new Map<string, number>();
  let overhead = 0;
  let overheadFiles = 0;
  for (const { leg, reading } of legs) {
    if (reading.overheadSeconds !== null) {
      overhead += reading.overheadSeconds;
      overheadFiles += reading.files.size;
    }
    if (reading.summaryFileCount !== null && reading.summaryFileCount !== reading.files.size) {
      throw new Error(
        `leg ${leg}: the summary says ${reading.summaryFileCount} files ran but ${reading.files.size} reporter lines were read`,
      );
    }
    for (const [file, seconds] of reading.files) {
      if (merged.has(file))
        throw new Error(`leg ${leg}: ${file} was already reported by another leg`);
      merged.set(file, seconds);
    }
  }
  return { files: merged, overheadPerFile: overheadFiles > 0 ? overhead / overheadFiles : null };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** One decimal place, the precision the table has always been written at. */
function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export interface CostTable {
  /** Per-file cost in seconds, keys sorted. */
  files: Record<string, number>;
  /** The mean of `files` — the cost a file the table has never measured is charged. */
  defaultSeconds: number;
  /** Import + transform + environment seconds per file, the median across the runs — what every file costs besides its tests. */
  overheadSeconds: number;
}

/**
 * Several runs' readings into one table. A file's cost is the MEDIAN of its
 * readings across the runs, so one slow runner or one contended database does
 * not set a file's cost for months. Only files that still exist (`existing`) are
 * kept: a file deleted since the runs would otherwise sit in the table for ever
 * (and `tests/vitest-shard-plan.test.ts` refuses such an entry). A file that
 * exists but ran on none of the runs is not invented — it takes the default.
 */
export function buildCostTable(
  runs: readonly RunReading[],
  existing: ReadonlySet<string>,
): CostTable {
  if (runs.length === 0) throw new Error('no runs to build the table from');
  const overheads = runs.flatMap((run) =>
    run.overheadPerFile === null ? [] : [run.overheadPerFile],
  );
  if (overheads.length === 0)
    throw new Error('no run printed its timing summary, so the per-file overhead is unknown');
  const samples = new Map<string, number[]>();
  for (const run of runs) {
    for (const [file, seconds] of run.files) {
      if (!existing.has(file)) continue;
      const list = samples.get(file) ?? [];
      list.push(seconds);
      samples.set(file, list);
    }
  }
  if (samples.size === 0) throw new Error('none of the measured files exists in this checkout');
  const files: Record<string, number> = {};
  let total = 0;
  for (const file of [...samples.keys()].sort()) {
    const cost = round1(median(samples.get(file) as number[]));
    files[file] = cost;
    total += cost;
  }
  return {
    files,
    defaultSeconds: round1(total / samples.size),
    overheadSeconds: Math.round(median(overheads) * 100) / 100,
  };
}

export interface Provenance {
  /** The CI run ids read, newest first. */
  runIds: readonly number[];
  /** The UTC date the table was generated, `YYYY-MM-DD`. */
  generatedOn: string;
}

/**
 * The JSON file the table lives in — stable key order, two-space indent, trailing
 * newline, and `runIds` on one line, which is how Prettier writes a short array of
 * numbers. The output is byte-for-byte what `prettier --check` accepts, so a
 * refresh never leaves `pnpm format:check` red.
 */
export function renderCostsJson(table: CostTable, provenance: Provenance): string {
  const document = {
    generatedBy: 'pnpm ci:vitest-costs',
    generatedOn: provenance.generatedOn,
    runIds: '__RUN_IDS__',
    defaultSeconds: table.defaultSeconds,
    overheadSeconds: table.overheadSeconds,
    files: table.files,
  };
  return `${JSON.stringify(document, null, 2).replace('"__RUN_IDS__"', `[${provenance.runIds.join(', ')}]`)}\n`;
}

const PROVENANCE_START = ' * <vitest-file-costs-provenance>';
const PROVENANCE_END = ' * </vitest-file-costs-provenance>';

/**
 * Rewrite the generated provenance lines in `vitestShardPlan.ts`'s comment above
 * `FILE_TEST_SECONDS`, so the comment names the runs the JSON was read from. The
 * two marker lines stay; everything between them is replaced. Throws when the
 * markers are missing or out of order rather than appending a second copy.
 */
export function rewriteProvenanceComment(
  source: string,
  table: CostTable,
  provenance: Provenance,
): string {
  const start = source.indexOf(PROVENANCE_START);
  const end = source.indexOf(PROVENANCE_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error('the provenance markers are missing from vitestShardPlan.ts');
  }
  const body = [
    PROVENANCE_START,
    ` * Generated ${provenance.generatedOn} by \`pnpm ci:vitest-costs\` from CI runs`,
    ` * ${provenance.runIds.join(', ')}:`,
    ` * ${Object.keys(table.files).length} files, default ${table.defaultSeconds}s, overhead ${table.overheadSeconds}s a file.`,
  ].join('\n');
  return `${source.slice(0, start)}${body}\n${source.slice(end)}`;
}
