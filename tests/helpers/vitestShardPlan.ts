import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { STRUCTURAL_GUARD_SPECS } from './structuralGuardLane';
import fileCosts from './vitestFileCosts.json';

// The Vitest leg plan (MOTIR-3912) — file→leg membership derived from MEASURED
// per-file cost, not from Vitest's `--shard=i/8` slice.
//
// WHY this exists. Vitest's own `--shard=i/n` is cost-blind, and it is worth
// saying precisely what it does because the intuitive answer is wrong: it is NOT
// an alphabetical slice. `BaseSequencer.shard()` sorts the specs by the SHA1 of
// their path and slices that — a fixed pseudo-random partition.
//
// On run 33251966134, the first 8-shard run, that draw put **19 of the 30 most
// expensive files in the suite on leg 6**: 2562s of test time against a 1458s
// mean, and the run's critical path. The legs' FILE COUNTS were even to within
// one; only the cost was not.
//
// ⚠️ THAT IS AN IMPROBABLE DRAW, AND THE REASON TO FIX IT RATHER THAN RE-ROLL IS
// THAT IT IS FROZEN. The hash is stable, so the same partition — and the same
// long pole — recurs on every run for the same file set; nothing about it drifts
// back toward balance. Replaying the sha1 slice offline against that run's
// measurements reproduces its per-leg costs (1323/1012/1353/1324/1452/2562/
// 1359/1279s) to within rounding, which is how the mechanism was confirmed
// rather than guessed at.
//
// So membership is computed here instead: `FILE_TEST_SECONDS` records what the
// expensive files actually cost and `assignLegs` bin-packs them across the legs
// (longest-processing-time first — the standard greedy makespan heuristic,
// deterministic and total). Simulated against the same run's measurements, the
// real spread drops from 2.52x to 1.03x.
//
// ⚠️ THIS DELIBERATELY DOES NOT COPY `tests/e2e/shard-plan.ts`'s GUARD, and the
// difference is the whole design. That file's guard fails the build when a spec
// has no measured cost entry, which is right for ~80 Playwright specs added a
// few a month and WRONG for 1364 unit-test files added continuously — copied
// over, it would fail every pull request that adds a test until somebody
// hand-measured it. The dependency is inverted here:
//
//   • Membership is computed from the file list DISCOVERED ON DISK, never from
//     the cost table's keys. Totality is therefore STRUCTURAL: every file that
//     exists is packed onto exactly one leg whether or not anyone measured it.
//     A file cannot be silently skipped by being absent from a table.
//   • Cost is a lookup WITH A DEFAULT. An unmeasured file gets
//     `DEFAULT_TEST_SECONDS`, lands on a leg, and runs. It costs a little
//     balance — never a red build, and never a skipped test.
//
// Consumed by `tests/helpers/vitestShardSequencer.ts`, which `vitest.collect.config.ts`
// installs as the run's sequencer — see that file for why the membership is
// applied there and NOT by narrowing `test.include`, which is the obvious move
// and a 7x performance bug. Guarded by
// `tests/vitest-shard-plan.test.ts`, which runs in the STRUCTURAL-GUARD lane
// rather than the sharded suite — a guard that rode on a leg would be a guard
// this plan could assign away, and the plan is what it exists to check.

/**
 * The legs, in matrix order.
 *
 * ⚠️ THE COUNT IS A DIAL, AND IT IS THE ONLY ONE THIS LANE HAS (MOTIR-3950).
 * Parallelism inside a leg is pinned to `TEST_DB_WORKERS` = `min(availableParallelism(), 8)`
 * and `availableParallelism()` on `ubuntu-latest` is 4, so a leg gets 4 workers
 * whatever this file says. Turning this number is what changes the lane.
 *
 * Two things move WITH it and are guarded rather than remembered:
 * `ci.yml`'s `test` matrix (same ids) and that job's `--shard=<leg>/N`
 * denominator. `tests/vitest-shard-plan.test.ts` asserts both, which matters
 * because a stale denominator does not fail — `CostBalancedSequencer` declines
 * a shard count it does not recognise and falls back to Vitest's own sha1
 * slice, correctly and invisibly, undoing the whole plan while staying green.
 *
 * 12 → 20 (2026-10): the suite doubled (1364 → ~3030 files) and a 12-leg PR run
 * took ~30 min on its slowest leg, with the cost table below four runs stale and a
 * 1.66x real spread. The table is re-measured from run 38000532850 (spread in the
 * packer's own model 1.03x) and the legs raised so a leg is ~14 min of work, not
 * ~23. The ~160s fixed cost per leg is the brake, so do not raise this blindly.
 *
 * 8 → 12 on measured numbers, not hope: at 8 legs the lane ran 9.4–10.8 min with
 * a 1.15x spread (run 33271194884), and the packer's model was within 2% of
 * actual on an undegraded runner (2529s predicted vs 2466s, run 33263282834).
 * Per-leg worker time ~1700s ⇒ ~1133s at twelve ⇒ ~8.3 min a leg. The brake is
 * the ~160s of fixed cost per leg (75s setup + ~85s coverage post-run), which is
 * why this stops at 12 rather than going further.
 */
export const VITEST_LEG_IDS = [
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  '10',
  '11',
  '12',
  '13',
  '14',
  '15',
  '16',
  '17',
  '18',
  '19',
  '20',
] as const;

export type VitestLegId = (typeof VITEST_LEG_IDS)[number];

/**
 * The suite's non-test per-file overhead, in seconds — what a file costs a
 * worker BESIDES running its tests.
 *
 * Read from the same runs as `FILE_TEST_SECONDS`, by the same refresh: each leg's
 * `Duration` summary, `(import + transform + environment) / files the leg ran`,
 * the median across the runs (provenance below). It was 1.92s when first
 * derived (run 33251966134, 1364 files) and had grown past 8s by MOTIR-12526,
 * whose refresh first measured it rather than carrying it forward.
 *
 * ⚠️ IT IS A FLAT CONSTANT AND THE REAL THING IS NOT FLAT. What a file costs to
 * import depends on which modules it pulls in, and Vitest reports import per
 * LEG, never per file, so a per-file number cannot be recovered from a run at
 * all. This over-charges the light files and under-charges the heavy ones. It is
 * a first approximation, it is far better than counting files, and it is written
 * down here so the next reader does not mistake it for a measurement it is not.
 */
export const PER_FILE_OVERHEAD_SECONDS: number = fileCosts.overheadSeconds;

/**
 * The cost charged to a file with no entry in `FILE_TEST_SECONDS` — the mean of
 * every measured file, written by the refresh below beside the table.
 *
 * Since MOTIR-12526 the table lists EVERY file the measured runs ran, so this
 * reaches only a file added after the last refresh. A new file could cost
 * anything; the mean is the unbiased guess, and the next refresh replaces it
 * with a measurement.
 */
export const DEFAULT_TEST_SECONDS: number = fileCosts.defaultSeconds;

/**
 * MEASURED per-file cost, in seconds of in-file test execution — every test file
 * the measured runs ran, read from `vitestFileCosts.json`.
 *
 * <vitest-file-costs-provenance>
 * Generated 2026-12-04 by `pnpm ci:vitest-costs` from CI runs
 * 47221823149, 47210068976, 47197798526:
 * 4230 files, default 10.2s, overhead 5.25s a file.
 * </vitest-file-costs-provenance>
 *
 * WHAT A NUMBER IS. Each file's duration on the default reporter's per-file line
 * in a `Vitest (n/20)` job log, the median across the runs above. Vitest
 * attributes hook time to the test it runs for, so it includes each file's
 * `beforeEach` truncate and seeding; it excludes import, transform and
 * environment setup, which `PER_FILE_OVERHEAD_SECONDS` charges instead. A run
 * counts only when every leg of its matrix concluded `success` — a skipped,
 * cancelled or failed leg reports durations that measure something else.
 *
 * WHY EVERY FILE, NOT ONLY THE HEAVY ONES. Until MOTIR-12526 the table listed
 * only files at or above 10s and charged the rest the default, which simulated
 * to a 1.034x spread against 1.001x for a full table (run 33251966134). The
 * cut-off was kept to spare a hand-maintained table its churn. The table is now
 * generated, so the churn costs nothing, and the cut-off had a second cost the
 * simulation could not show: a heavy file added after a refresh was charged the
 * default until the next one — 3,105 of 4,303 files sat on the default when this
 * was re-measured, and the legs ran 20 to 30 minutes.
 *
 * WHY A JSON FILE WITH A `.d.json.ts` SIDECAR. ~4,300 keys in a TypeScript
 * literal, or in a JSON file the checker parses, would each get a property in
 * the program's types for nothing (`tsconfig.base.json`, MOTIR-8405, says why a
 * JSON file is priced by its size); `vitestFileCosts.d.json.ts` declares the
 * shape instead.
 *
 * TO RE-MEASURE: `pnpm ci:vitest-costs` (`scripts/ci/measure-vitest-file-costs.ts`)
 * reads the last three complete green runs through `gh` and rewrites the JSON and
 * the provenance lines above; commit both. Re-measure whenever the observed leg
 * spread climbs — the guard checks this table against itself, so it cannot tell
 * you the table has gone stale. That is what the first green run of any change
 * here is for.
 */
export const FILE_TEST_SECONDS: Readonly<Record<string, number>> = fileCosts.files;

/** The repository root, resolved from this module rather than `process.cwd()`. */
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Every test file the sharded suite can run, as repo-relative POSIX paths,
 * sorted.
 *
 * ⚠️ THIS GLOB AND ITS EXCLUSION MUST MATCH `vitest.config.ts`'s `include` /
 * `exclude` EXACTLY, and `tests/vitest-shard-plan.test.ts` asserts that they do.
 * They are the same statement made twice: the config decides what the suite
 * runs, this decides how it is divided, and a file the division cannot see is a
 * file that never runs on any leg — silently, because a leg that was given
 * fewer files still passes.
 */
export function discoverTestFiles(root: string = REPO_ROOT): string[] {
  const guards = new Set<string>(STRUCTURAL_GUARD_SPECS);
  return globSync('tests/**/*.test.{ts,tsx}', { cwd: root })
    .map((f) => f.split('\\').join('/'))
    .filter((f) => !guards.has(f))
    .sort();
}

/** What a file is assumed to cost a worker, in seconds — tests plus overhead. */
export function costSeconds(file: string): number {
  return (FILE_TEST_SECONDS[file] ?? DEFAULT_TEST_SECONDS) + PER_FILE_OVERHEAD_SECONDS;
}

/**
 * Bin-pack the files across the legs by cost — longest-processing-time first:
 * walk them from most to least expensive and hand each to the leg with the
 * least load so far.
 *
 * Deterministic by construction: the sort tie-breaks on the file name and the
 * leg choice tie-breaks on matrix order, so the same inputs always yield the
 * same assignment. That is load-bearing rather than tidy — all eight legs
 * compute this INDEPENDENTLY, on their own runner, and a non-deterministic
 * packer would silently drop or double-run files with every leg still green.
 */
export function assignLegs(
  files: readonly string[] = discoverTestFiles(),
  legIds: readonly string[] = VITEST_LEG_IDS,
): Record<string, string[]> {
  const assignment: Record<string, string[]> = {};
  const load: number[] = [];
  for (const id of legIds) {
    assignment[id] = [];
    load.push(0);
  }
  const ordered = [...files].sort((a, b) => {
    const delta = costSeconds(b) - costSeconds(a);
    return delta !== 0 ? delta : a.localeCompare(b);
  });
  for (const file of ordered) {
    let pick = 0;
    for (let i = 1; i < legIds.length; i++) {
      if ((load[i] ?? 0) < (load[pick] ?? 0)) pick = i;
    }
    assignment[legIds[pick] as string]?.push(file);
    load[pick] = (load[pick] ?? 0) + costSeconds(file);
  }
  for (const id of legIds) assignment[id]?.sort();
  return assignment;
}

/** The test files assigned to `legId`, or `null` when it is not a leg. */
export function filesForLeg(legId: string): string[] | null {
  return assignLegs()[legId] ?? null;
}

/** The total assumed cost of a leg, in seconds. */
export function legCostSeconds(legId: string): number {
  return (filesForLeg(legId) ?? []).reduce((sum, f) => sum + costSeconds(f), 0);
}
