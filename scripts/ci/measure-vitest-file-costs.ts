/**
 * Re-measure the Vitest leg cost table from green CI runs (MOTIR-12526).
 *
 *   pnpm ci:vitest-costs                      # the last 3 complete, green full-suite runs
 *   pnpm ci:vitest-costs --last 5
 *   pnpm ci:vitest-costs --runs 47221823149,47210068976
 *
 * It asks `gh` (signed in to the repository) for the runs and their Vitest leg
 * logs, reads each file's duration off the default reporter's lines, takes each
 * file's median across the runs, and writes:
 *
 *   - `tests/helpers/vitestFileCosts.json` — the table and the run ids it came from;
 *   - the provenance lines in `tests/helpers/vitestShardPlan.ts`'s comment above
 *     `FILE_TEST_SECONDS`.
 *
 * Commit both. Every decision — which runs count, how a log is read, how runs
 * become one number — is in `scripts/ci/vitestFileCosts.ts`. This file does the
 * I/O, through an injected `Io` so `tests/scripts/measure-vitest-file-costs.test.ts`
 * can drive it against a fake `gh`.
 *
 * A run counts only when every leg of its Vitest matrix concluded `success`
 * (`completeLegJobs`): a skipped, cancelled or failed leg still reports
 * durations, and they measure something other than the work.
 *
 * Run it from the repository root. It needs no database and runs no test.
 */
/* eslint-disable no-console -- this is a CLI script; stdout is its interface. */
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  buildCostTable,
  completeLegJobs,
  mergeRunLegs,
  parseLegLog,
  renderCostsJson,
  rewriteProvenanceComment,
  type CiJob,
  type LegJob,
  type RunReading,
} from './vitestFileCosts';

export const COSTS_JSON = 'tests/helpers/vitestFileCosts.json';
export const SHARD_PLAN = 'tests/helpers/vitestShardPlan.ts';
/** The events whose CI run executes the whole Vitest suite. */
const FULL_SUITE_EVENTS = new Set(['pull_request', 'merge_group']);
/** How far back to look for qualifying runs before giving up. */
const CANDIDATE_LIMIT = 60;
/** Retry waits for a GitHub 5xx — the API answers 502 now and then, mostly on large job lists. */
const RETRY_WAITS_MS = [2_000, 8_000];

/** Everything the refresh touches outside its own process. */
export interface Io {
  /** Run `gh` with these arguments and return its stdout; throws as `execFileSync` does. */
  exec(args: readonly string[]): string;
  sleep(ms: number): void;
  /** The test files in the checkout, repository-relative with `/` separators. */
  testFiles(): string[];
  read(path: string): string;
  write(path: string, content: string): void;
  log(line: string): void;
  today(): string;
}

export function isServerError(error: unknown): boolean {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return typeof stderr === 'string' && /HTTP 5\d\d/.test(stderr);
}

function gh(io: Io, args: readonly string[]): string {
  for (let attempt = 0; ; attempt++) {
    try {
      return io.exec(args);
    } catch (error) {
      const wait = RETRY_WAITS_MS[attempt];
      if (wait === undefined || !isServerError(error)) throw error;
      io.sleep(wait);
    }
  }
}

export function parseArgs(argv: readonly string[]): { runIds: number[] | null; last: number } {
  let runIds: number[] | null = null;
  let last = 3;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--runs' && value) {
      runIds = value.split(',').map((id) => Number(id.trim()));
      i++;
    } else if (arg === '--last' && value) {
      last = Number(value);
      i++;
    } else {
      throw new Error(`unknown argument ${arg ?? ''} — use --runs <id,id,…> or --last <n>`);
    }
  }
  if (runIds?.some((id) => !Number.isInteger(id) || id <= 0))
    throw new Error('--runs takes CI run ids');
  if (!Number.isInteger(last) || last < 1) throw new Error('--last takes a positive whole number');
  return { runIds, last };
}

function legJobsOf(io: Io, runId: number): LegJob[] | null {
  const jobs = JSON.parse(
    gh(io, ['run', 'view', String(runId), '--json', 'jobs', '--jq', '.jobs']),
  ) as CiJob[];
  return completeLegJobs(jobs);
}

/** The newest `last` runs whose whole Vitest matrix is green. */
function pickRuns(io: Io, last: number): Array<{ runId: number; legs: LegJob[] }> {
  const candidates = JSON.parse(
    gh(io, [
      'run',
      'list',
      '--workflow',
      'ci.yml',
      '--status',
      'success',
      '--limit',
      String(CANDIDATE_LIMIT),
      '--json',
      'databaseId,event',
    ]),
  ) as Array<{ databaseId: number; event: string }>;
  const picked: Array<{ runId: number; legs: LegJob[] }> = [];
  for (const run of candidates) {
    if (!FULL_SUITE_EVENTS.has(run.event)) continue;
    let legs: LegJob[] | null;
    try {
      legs = legJobsOf(io, run.databaseId);
    } catch (error) {
      if (!isServerError(error)) throw error;
      io.log(`run ${run.databaseId}: GitHub kept answering 5xx for its jobs — skipped`);
      continue;
    }
    if (legs) picked.push({ runId: run.databaseId, legs });
    if (picked.length === last) break;
  }
  if (picked.length < last) {
    throw new Error(
      `found ${picked.length} complete green runs in the last ${CANDIDATE_LIMIT}, wanted ${last}`,
    );
  }
  return picked;
}

function namedRuns(io: Io, runIds: readonly number[]): Array<{ runId: number; legs: LegJob[] }> {
  return runIds.map((runId) => {
    const legs = legJobsOf(io, runId);
    if (!legs) throw new Error(`run ${runId} is not a complete, green Vitest run`);
    return { runId, legs };
  });
}

function readRun(io: Io, runId: number, legs: readonly LegJob[]): RunReading {
  const readings = legs.map(({ leg, jobId }) => ({
    leg,
    reading: parseLegLog(
      // No `--allow-escape-sequences`: that flag only exists from gh 2.92, and gh
      // already leaves output raw when stdout is a pipe. parseLegLog strips ANSI.
      gh(io, ['api', `repos/{owner}/{repo}/actions/jobs/${jobId}/logs`]),
    ),
  }));
  const run = mergeRunLegs(readings);
  io.log(
    `run ${runId}: ${legs.length} legs, ${run.files.size} files, overhead ${run.overheadPerFile?.toFixed(2) ?? '?'}s a file`,
  );
  return run;
}

/** The whole refresh: pick or read the runs, build the table, write both files. */
export function refresh(argv: readonly string[], io: Io): void {
  const { runIds, last } = parseArgs(argv);
  const runs = runIds ? namedRuns(io, runIds) : pickRuns(io, last);
  const readings = runs.map(({ runId, legs }) => readRun(io, runId, legs));
  const table = buildCostTable(readings, new Set(io.testFiles()));
  const provenance = { runIds: runs.map((r) => r.runId), generatedOn: io.today() };
  io.write(COSTS_JSON, renderCostsJson(table, provenance));
  io.write(SHARD_PLAN, rewriteProvenanceComment(io.read(SHARD_PLAN), table, provenance));
  io.log(
    `wrote ${COSTS_JSON}: ${Object.keys(table.files).length} files, default ${table.defaultSeconds}s, overhead ${table.overheadSeconds}s, ` +
      `from runs ${provenance.runIds.join(', ')}`,
  );
}

/* v8 ignore start -- the real I/O, exercised by running the script itself. */
const nodeIo: Io = {
  exec: (args) =>
    execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  testFiles: () => globSync('tests/**/*.test.{ts,tsx}').map((f) => f.split('\\').join('/')),
  read: (path) => readFileSync(path, 'utf8'),
  write: (path, content) => writeFileSync(path, content),
  log: (line) => console.log(line),
  today: () => new Date().toISOString().slice(0, 10),
};

if (
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  refresh(process.argv.slice(2), nodeIo);
}
/* v8 ignore stop */
