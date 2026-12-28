import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
// A plain-node CI script with JSDoc types, imported here so its parser is
// exercised by the suite rather than only by CI. `allowJs` + `checkJs` off means
// TypeScript reads its JSDoc and types these four — which is why every reading
// below has to answer the `| null` the parser really returns.
import {
  budgetRefusal,
  childEnv,
  childHeapLimitBytes,
  DECLARED_HEAP_BUDGET_BYTES,
  inDependencyOrder,
  nearTheLine,
  nearTheLineWarning,
  overTheLine,
  parseDiagnostics,
  projectsOf,
} from '../scripts/ci/assert-typecheck-headroom.mjs';

// Guard for MOTIR-4294 — the heap-headroom tripwire, in three parts:
//
//   1. the `typecheck` job actually RUNS the script (a tripwire nothing invokes
//      is a file);
//   2. `package.json`'s `typecheck` script carries no `--max-old-space-size`
//      (MOTIR-4293 removed it, and a bump that creeps back makes every reading
//      below meaningless — the lane would be measuring a ceiling somebody
//      raised rather than the one it runs under);
//   3. the PARSER reads a real `--extendedDiagnostics` run, and the threshold
//      comparison bites.
//
// Mould: `tests/ci-job-timeouts.test.ts` — read the real workflow text, strip
// comments so a ceiling quoted in prose satisfies nothing, and prove each
// predicate on a synthetic violation.
//
// ── The fixtures are CAPTURED, not written ──────────────────────────────────
// `tests/fixtures/typecheckHeadroom/*.txt` are the verbatim stdout of two real
// `tsc -b … --extendedDiagnostics` runs on this repository, at the TypeScript
// version `package.json` pins. That matters more than it looks: the parser's
// whole job is to read a format nobody controls, and a hand-written fixture
// tests the parser against the author's memory of that format rather than
// against the format. The scripts-project capture also carries TWO blocks — its
// dependency was built on the way — which is exactly the case the parser's
// "take the LAST" rule exists for, and it is the case a hand-written fixture
// would not have thought to include.

const ROOT = process.cwd();
const WORKFLOW = join(ROOT, '.github/workflows/ci.yml');
const SCRIPT = 'scripts/ci/assert-typecheck-headroom.mjs';

const codeOf = (text: string): string =>
  text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

/** The `typecheck` job's body, comments stripped. */
function typecheckJob(): string {
  const yaml = readFileSync(WORKFLOW, 'utf8');
  const lines = yaml.split('\n');
  const at = lines.findIndex((l) => /^ {2}typecheck:\s*$/.test(l));
  expect(at, 'no `typecheck` job in ci.yml').toBeGreaterThan(-1);
  const body: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== '' && !/^\s/.test(line)) break;
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(line)) break;
    body.push(line);
  }
  return codeOf(body.join('\n'));
}

const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

const fixture = (name: string): string =>
  readFileSync(join(ROOT, 'tests/fixtures/typecheckHeadroom', name), 'utf8');

// The two captures, and the limit that puts one over the line and the other
// under it. 3.4 GiB is chosen so the comparison is a real one: the tests project
// measured 3.41 GB and the scripts project 2.03 GB in these very runs.
const SCRIPTS_CAPTURE = fixture('scripts-project.txt');
const TESTS_CAPTURE = fixture('tests-project.txt');
const LIMIT_BYTES = 3.4 * 1024 ** 3;

describe('the typecheck lane reads its own heap number (MOTIR-4294)', () => {
  it('runs the headroom script as its type-check step', () => {
    const job = typecheckJob();
    expect(job, `the \`typecheck\` job must run ${SCRIPT}`).toContain(SCRIPT);
    // …and NOT a bare `pnpm typecheck` beside it. The script subsumes it; running
    // both would type-check the repository twice and report the number once.
    expect(job, 'the script subsumes `pnpm typecheck` — do not run both').not.toMatch(
      /^\s*-\s*run:\s*pnpm typecheck\s*$/m,
    );
  });

  // ⚠️ THE `packages/*` BUILD THIS LANE NEEDS IS PINNED IN
  // `tests/ci-package-build.test.ts`, not here. It began as a typecheck-lane
  // assertion, because the typecheck lane is where the missing `dist` first went
  // red (`TS2305: … has no exported member 'Button'` across files the diff never
  // touched). It is the same defect in four lanes — the git-ignored `dist` is
  // built by the root `postinstall`, and every lane skips its install on a
  // node_modules cache hit — so the assertion belongs where it can be made once
  // over all of them, with the lanes that do NOT need it argued for.

  it('BITES on a workflow whose typecheck job runs a bare `pnpm typecheck`', () => {
    // The mutation case for the workflow half: the predicate is two `toContain`s,
    // and a predicate never watched to fail may be matching nothing.
    const regressed = codeOf(['    steps:', '      - run: pnpm typecheck'].join('\n'));
    expect(regressed).not.toContain(SCRIPT);
    expect(regressed).toMatch(/^\s*-\s*run:\s*pnpm typecheck\s*$/m);
  });

  it('keeps the heap bump out of `package.json`’s typecheck script', () => {
    expect(packageJson.scripts.typecheck).toBe('tsc -b tsconfig.solution.json');
    expect(packageJson.scripts.typecheck).not.toMatch(/max-old-space-size/);
    // The BUILD script keeps its own, for the reason the `build` job's comment
    // gives: `next build` runs TypeScript in a build worker on top of the
    // compile, in one process. Pinned so "remove the bumps" never takes that one.
    expect(packageJson.scripts.build).toMatch(/max-old-space-size/);
  });

  it('BITES on a `typecheck` script that has taken a bump again', () => {
    const regressed = 'NODE_OPTIONS=--max-old-space-size=6144 tsc -b tsconfig.solution.json';
    expect(regressed).toMatch(/max-old-space-size/);
  });

  it('parses a REAL `--extendedDiagnostics` run at the pinned TypeScript version', () => {
    const scripts = parseDiagnostics(SCRIPTS_CAPTURE);
    const tests = parseDiagnostics(TESTS_CAPTURE);
    expect(scripts, 'the pinned TypeScript stopped printing `Memory used`').not.toBeNull();
    expect(tests).not.toBeNull();
    if (!scripts || !tests) throw new Error('unreachable — asserted above');
    // Real numbers from those runs, so a parser that started matching the wrong
    // line (the `Aggregate Memory used` one, say) fails here rather than
    // reporting a plausible number.
    expect(scripts.memoryKb).toBe(2130498);
    expect(scripts.files).toBe(1998);
    expect(tests.memoryKb).toBe(3576854);
    expect(tests.files).toBe(7139);
  });

  it('takes the LAST block, because a dependency is built in the same process', () => {
    // The scripts capture carries TWO blocks: `tsc -b tsconfig.scripts.json`
    // built the app project on the way. The first block is the app's (5511
    // files); the answer is the second.
    expect(SCRIPTS_CAPTURE.match(/^Memory used:/gm)).toHaveLength(2);
    expect(SCRIPTS_CAPTURE).toContain('Files:                         5511');
    expect(parseDiagnostics(SCRIPTS_CAPTURE)?.files).toBe(1998);
  });

  it('returns null on output that carries no reading at all', () => {
    // What an up-to-date `tsc -b` prints: nothing. The script treats that as a
    // hard failure rather than as a pass, because a tripwire that cannot read
    // its number is not one.
    expect(parseDiagnostics('')).toBeNull();
    expect(parseDiagnostics('Projects in this build:\n  * tsconfig.app.json\n')).toBeNull();
  });

  it('fails the reading that is over the line and passes the one that is under', () => {
    const readings = [
      { project: 'tsconfig.scripts.json', memoryKb: parseDiagnostics(SCRIPTS_CAPTURE)!.memoryKb },
      { project: 'tsconfig.tests.json', memoryKb: parseDiagnostics(TESTS_CAPTURE)!.memoryKb },
    ];
    const breached = overTheLine(readings, LIMIT_BYTES, 0.9);
    expect(breached.map((b) => b.project)).toEqual(['tsconfig.tests.json']);
    expect(breached[0]!.fraction).toBeGreaterThan(0.9);
    // …and nothing is over the line at the lane's DECLARED budget — 4345298944
    // bytes, the 4.05 GB heap these captures were taken under (MOTIR-5696).
    expect(overTheLine(readings, DECLARED_HEAP_BUDGET_BYTES, 0.9)).toEqual([]);
  });

  it('WARNS on a project between 80% and the line, and stays silent either side of it (MOTIR-8353)', () => {
    // The early warning exists because the line was only ever seen from the far
    // side: an unrelated pull request thrown out of the merge queue. A reading
    // over the line is the gate's business, not the warning's, so the two bands
    // never overlap.
    const gbKb = (fraction: number) => Math.round((fraction * LIMIT_BYTES) / 1024);
    const readings = [
      { project: 'quiet', memoryKb: gbKb(0.79) },
      { project: 'nearing', memoryKb: gbKb(0.85) },
      { project: 'over', memoryKb: gbKb(0.95) },
    ];
    const near = nearTheLine(readings, LIMIT_BYTES, 0.8, 0.9);
    expect(near.map((r) => r.project)).toEqual(['nearing']);
    expect(overTheLine(readings, LIMIT_BYTES, 0.9).map((r) => r.project)).toEqual(['over']);

    // One workflow command per line, or the runner does not read it as one.
    const line = nearTheLineWarning(near[0]!, 0.9);
    expect(line).toMatch(/^::warning title=TypeScript heap headroom::nearing is at 85\.0%/);
    expect(line).toContain('fails above 90%');
    // Any project can be the one nearing the line (the app project was the first
    // to trip it), so the advice must not assume a tests/ project.
    expect(line).not.toContain('tests/ directory');
    expect(line).not.toContain('\n');
  });

  it('reads the solution’s projects and orders them dependencies-first', () => {
    const declared = projectsOf(readFileSync(join(ROOT, 'tsconfig.solution.json'), 'utf8'));
    expect(declared).toContain('tsconfig.app.json');
    expect(declared).toContain('tsconfig.tests.json');
    expect(declared.length).toBeGreaterThanOrEqual(4);

    // ⚠️ THE ORDER IS LOAD-BEARING AND ITS FAILURE IS SILENT. `tsc -b <p>` builds
    // `p`'s dependencies in the SAME process, so measuring the tests project
    // before the scripts project reports the two together — and the scripts
    // project, now up to date, then prints no diagnostics and looks like a
    // parser fault. Both halves of that were observed while this was written.
    const refs: Record<string, string[]> = {
      a: [],
      b: ['a'],
      c: ['a', 'b'],
    };
    expect(inDependencyOrder(['c', 'b', 'a'], (p: string) => refs[p] ?? [])).toEqual([
      'a',
      'b',
      'c',
    ]);
    // A project reachable only as somebody's dependency is built on the way and
    // is not measured twice.
    expect(inDependencyOrder(['c'], (p: string) => refs[p] ?? [])).toEqual(['c']);
  });

  it('parses the diagnostics of an ACTUAL `tsc` run, not only the captured one', () => {
    // ⚠️ THE SEAM (MOTIR-4300). Every assertion above reads a FIXTURE, and a
    // fixture is a photograph: it proves the parser reads the format as it was
    // on the day it was captured, and it will keep proving that after a
    // TypeScript upgrade changes the format. This is the assertion that goes red
    // instead — it runs the compiler that `package.json` pins, right now, and
    // parses what it actually printed.
    //
    // The SMALLEST project, into a THROWAWAY outDir: the package is ~3 s cold,
    // and writing somewhere else means this test neither reads nor invalidates
    // the `.tsout/` state a concurrent `pnpm typecheck` is using.
    const out = mkdtempSync(join(tmpdir(), 'typecheck-headroom-'));
    try {
      const output = execFileSync(
        process.execPath,
        [
          join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
          '-p',
          join(ROOT, 'packages/orchestrator/tsconfig.json'),
          '--outDir',
          out,
          '--tsBuildInfoFile',
          join(out, 'tsconfig.tsbuildinfo'),
          '--extendedDiagnostics',
        ],
        { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
      );

      const parsed = parseDiagnostics(output);
      expect(parsed, 'the pinned TypeScript stopped printing `Memory used`').not.toBeNull();
      if (!parsed) throw new Error('unreachable — asserted above');
      // Real numbers, so a parser that matched the wrong line still fails: the
      // package is small but not empty, and it does allocate.
      expect(parsed.files).toBeGreaterThan(100);
      expect(parsed.memoryKb).toBeGreaterThan(50_000);
      // …and the reading is a plausible fraction of a real heap rather than a
      // number in the wrong unit, which is the other way a parser goes wrong
      // quietly (bytes read as kilobytes gates on nothing for ever).
      expect((parsed.memoryKb * 1024) / 1024 ** 3).toBeLessThan(4);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  // ── The BASELINE PROBE (MOTIR-4422) ──────────────────────────────────────
  //
  // MOTIR-4294 derived the 90% from a "run-to-run spread ~1.5 points", and
  // MOTIR-4422 measured 2.9 on the tests project and 11.7 on the app project over
  // seven builds of an unchanged tree. It also found that the "2.58 GB baseline
  // every project pays" three documents taught is not a floor at all — it is the
  // declaration closure a project's own bodies import, and `tsconfig.e2e.json`
  // references the same app project with MORE bodies than `tsconfig.scripts.json`
  // for less than half the memory.
  //
  // The probe is what makes that number READABLE rather than inferred: the tests
  // project's own options and references with ONE body instead of 1682, so the gap
  // between the two readings is the bodies and the probe's own reading is
  // everything else. It measured 0.14 GB / 3.4%, against 2.58 GB / 64% inferred.
  //
  // ⚠️ THE INSTRUMENT IS ONLY VALID WHILE THE TWO PROJECTS AGREE ON EVERYTHING
  // BUT THE INCLUDE SET, which is what these assertions hold. A probe that
  // quietly stopped referencing the scripts project, or stopped emitting
  // declarations, would still produce a number — a smaller one — and the
  // subtraction built on it would be wrong with no symptom.

  const BASELINE_DIR = 'scripts/ci/typecheck-baseline';

  const readJsonc = (rel: string): Record<string, unknown> => {
    const parsed = ts.parseConfigFileTextToJson(rel, readFileSync(join(ROOT, rel), 'utf8'));
    expect(parsed.error, `${rel}: does not parse as JSONC`).toBeUndefined();
    return parsed.config as Record<string, unknown>;
  };

  it('is `tsconfig.tests.json` with the bodies removed — same options, same references', () => {
    const tests = readJsonc('tsconfig.tests.json');
    const probe = readJsonc(`${BASELINE_DIR}/tsconfig.json`);
    const testOptions = tests.compilerOptions as Record<string, unknown>;
    const probeOptions = probe.compilerOptions as Record<string, unknown>;

    for (const key of ['composite', 'noEmit', 'emitDeclarationOnly', 'declaration'] as const) {
      expect(probeOptions[key], `the probe's ${key} must match the tests project`).toBe(
        testOptions[key],
      );
    }
    // The same base options, and the same referenced projects — expressed
    // from the probe's own directory, three levels down.
    expect(probe.extends).toBe('../../../tsconfig.base.json');
    expect(tests.extends).toBe('./tsconfig.base.json');
    expect(projectsOf(JSON.stringify(probe))).toEqual(
      projectsOf(JSON.stringify(tests)).map((p) => `../../../${p}`),
    );
    // ONE body. If this ever globs, the probe has stopped measuring the floor.
    expect(probe.include).toEqual(['probe.ts']);
  });

  it('owns its body — the scripts project excludes it, so no file is in two projects', () => {
    const scripts = readJsonc('tsconfig.scripts.json');
    expect(scripts.exclude, 'scripts/**/*.ts would otherwise also claim probe.ts').toContain(
      `${BASELINE_DIR}/**`,
    );
  });

  it('stays OFF the solution, and the typecheck lane never pays for it', () => {
    const solution = projectsOf(readFileSync(join(ROOT, 'tsconfig.solution.json'), 'utf8'));
    expect(solution, 'the probe is an instrument, not a lane').not.toContain(BASELINE_DIR);
    // The behavioural half: `pnpm typecheck` builds the solution, and the CI step
    // runs the script WITHOUT `--baseline`. So adding the probe cost CI nothing,
    // and a later edit that quietly opts the lane in shows up here.
    expect(typecheckJob()).not.toContain('--baseline');
  });

  it('is reachable — the script names it, behind the flag', () => {
    const src = readFileSync(join(ROOT, SCRIPT), 'utf8');
    expect(src).toContain(`const BASELINE_PROJECT = '${BASELINE_DIR}'`);
    expect(src, 'the probe must be measured only under --baseline').toMatch(
      /if \(process\.argv\.includes\('--baseline'\)\) projects\.push\(BASELINE_PROJECT\);/,
    );
  });

  // ── The DECLARED denominator (MOTIR-5696) ────────────────────────────────
  //
  // The gate used to divide by `v8.getHeapStatistics().heap_size_limit`, which
  // node derives from the machine's RAM — so the 90% line was a property of the
  // runner. It now divides by a declared budget, and a declared budget is only
  // honest while the children really have that much heap: one LARGER than their
  // heap reads green right up to an OOM with no file named. These hold both halves.

  it('divides by the DECLARED budget, never by the machine’s heap', () => {
    const src = readFileSync(join(ROOT, SCRIPT), 'utf8');
    const code = src
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*)/.test(l))
      .join('\n');
    expect(code).toMatch(/process\.env\[LIMIT_OVERRIDE_ENV\] \?\? DECLARED_HEAP_BUDGET_BYTES/);
    // The one `heap_size_limit` left in the code is the CHILD probe's, inside a
    // string handed to a spawned node — never this process's own statistics.
    expect(code).not.toMatch(/\bv8\.getHeapStatistics\(\)/);
    expect(code).not.toMatch(/import v8 from/);
    expect(DECLARED_HEAP_BUDGET_BYTES).toBe(4_345_298_944);
  });

  it('REFUSES a budget larger than the children’s real heap, naming both numbers', () => {
    const child = 4_345_298_944;
    expect(budgetRefusal(child, child), 'equal is honest').toBeNull();
    expect(budgetRefusal(3 * 1024 ** 3, child), 'under fires early, which is allowed').toBeNull();
    const refusal = budgetRefusal(8 * 1024 ** 3, child);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain(String(8 * 1024 ** 3));
    expect(refusal).toContain(String(child));
  });

  it('REFUSES a budget that is not a positive number — NaN would pass everything', () => {
    // `Number('abc')` is NaN, every fraction is then NaN, and `NaN > 0.9` is
    // false — so without this an override typo is a gate that passes the tree.
    expect(overTheLine([{ project: 'p', memoryKb: 1e9 }], Number.NaN, 0.9)).toEqual([]);
    expect(budgetRefusal(Number.NaN, 4e9)).not.toBeNull();
    expect(budgetRefusal(0, 4e9)).not.toBeNull();
    expect(budgetRefusal(-1, 4e9)).not.toBeNull();
  });

  it('checks the budget against the CHILD’s heap, which a parent bump does not raise', () => {
    // The numerator is measured in a child spawned with `childEnv`, so the
    // denominator's honesty is a property of THAT process. A parent run under
    // `--max-old-space-size` has a bigger heap of its own and would wave a
    // too-large budget through if it were the one asked.
    const bumped = { ...process.env, NODE_OPTIONS: '--max-old-space-size=256' };
    expect(childEnv(bumped).NODE_OPTIONS).toBe('');
    const plain = childHeapLimitBytes({ ...process.env, NODE_OPTIONS: '' });
    expect(plain).toBeGreaterThan(512 * 1024 ** 2);
    // The 256 MB flag is stripped, so the child reports the machine default.
    expect(childHeapLimitBytes(bumped)).toBe(plain);
  });

  it('parses a tsconfig whose include glob contains `/**/`', () => {
    // The regression this file's own parser hit: a comment-stripping regex turns
    // `"scripts/**/*.tsx"` into `"scripts*.tsx"`, because `/**/` is a valid
    // empty block comment. The script uses TypeScript's own JSONC parser for
    // exactly this, and the assertion pins it against a re-introduced regex.
    const withGlob = `{
      // a comment
      "include": ["scripts/**/*.tsx"],
      "references": [{ "path": "./tsconfig.app.json" }]
    }`;
    expect(projectsOf(withGlob)).toEqual(['tsconfig.app.json']);
  });
});
