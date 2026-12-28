import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// EVERY JOB THAT CHECKS OUT GIVES UP ON A STALLED FETCH (MOTIR-13692).
//
// git has no low-speed abort by default, so a `git fetch` whose HTTPS transfer
// stalls inside `actions/checkout` never fails. Checkout's own retry therefore
// never runs, and the job hangs silently until `timeout-minutes` cancels it with
// no test run. `GIT_HTTP_LOW_SPEED_LIMIT` and `GIT_HTTP_LOW_SPEED_TIME` turn the
// stall into a failed fetch, which checkout does retry.
//
// The rule is judged per checkout STEP, on the environment that step really gets:
// the workflow's `env`, under the job's, under the step's. `env` does not cross
// into a called workflow, so a caller's pair does not cover its callee, and each
// file must carry its own. Workflows are discovered, never listed.

const LIMIT = 'GIT_HTTP_LOW_SPEED_LIMIT';
const TIME = 'GIT_HTTP_LOW_SPEED_TIME';
/** A stall has to fail within about a minute, so three attempts fit a 10-minute job. */
const MAX_SECONDS = 60;

type Env = Record<string, unknown>;
interface Step {
  uses?: string;
  env?: Env;
}
interface Workflow {
  env?: Env;
  jobs?: Record<string, { env?: Env; steps?: Step[] }>;
}
interface Source {
  name: string;
  source: string;
}

const isCheckout = (step: Step): boolean => step.uses?.startsWith('actions/checkout@') ?? false;

/** A positive whole number, as git reads it; null for anything git would not honour. */
function positive(value: unknown): number | null {
  const text = String(value ?? '');
  return /^[1-9]\d*$/.test(text) ? Number(text) : null;
}

/** Every checkout step in the files, with the environment it runs with. */
function checkouts(files: Source[]): Array<{ at: string; env: Env }> {
  return files.flatMap(({ name, source }) => {
    const workflow = parse(source) as Workflow;
    return Object.entries(workflow.jobs ?? {}).flatMap(([job, { env, steps }]) =>
      (steps ?? [])
        .filter(isCheckout)
        .map((step) => ({ at: `${name}:${job}`, env: { ...workflow.env, ...env, ...step.env } })),
    );
  });
}

/** The jobs with a checkout that would hang on a stalled fetch, as `file:job`. */
function offenders(files: Source[]): string[] {
  return checkouts(files)
    .filter(({ env }) => {
      const seconds = positive(env[TIME]);
      return positive(env[LIMIT]) === null || seconds === null || seconds > MAX_SECONDS;
    })
    .map(({ at }) => at);
}

function yamlFiles(dir: string): Source[] {
  const root = path.join(process.cwd(), '.github', dir);
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((name) => ({ name, source: readFileSync(path.join(root, name), 'utf8') }));
}

const checkoutJob = (job: string, env = ''): string =>
  `  ${job}:\n    runs-on: ubuntu-latest\n${env}    steps:\n      - uses: actions/checkout@v6\n`;
const pair = (limit: string, time: string, indent = ''): string =>
  `${indent}env:\n${indent}  ${LIMIT}: ${limit}\n${indent}  ${TIME}: ${time}\n`;
const judge = (source: string): string[] => offenders([{ name: 'fixture.yml', source }]);

describe('a stalled checkout fetch fails and is retried', () => {
  it('names a checkout job with neither variable, and passes one covered by its workflow or job', () => {
    expect(judge(`jobs:\n${checkoutJob('bare')}`)).toEqual(['fixture.yml:bare']);
    expect(judge(`${pair("'1000'", "'60'")}jobs:\n${checkoutJob('covered')}`)).toEqual([]);
    expect(
      judge(`jobs:\n${checkoutJob('own', pair("'1000'", "'60'", '    '))}${checkoutJob('bare')}`),
    ).toEqual(['fixture.yml:bare']);
  });

  it('names a job whose values do not abort, or abort too late', () => {
    for (const [limit, time] of [
      ["'0'", "'60'"],
      ["'1000'", "'0'"],
      ["'1000'", "''"],
      ["'1000'", "'600'"],
    ] as const) {
      expect(judge(`${pair(limit, time)}jobs:\n${checkoutJob('weak')}`)).toEqual([
        'fixture.yml:weak',
      ]);
    }
  });

  it('names a job that switches the workflow-level abort off, and ignores a job with no checkout', () => {
    const off = pair("'0'", "'0'", '    ');
    const other = '  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n';
    const called = '  called:\n    uses: ./.github/workflows/other.yml\n';
    expect(
      judge(`${pair('1000', '60')}jobs:\n${checkoutJob('off', off)}${other}${called}`),
    ).toEqual(['fixture.yml:off']);
    expect(judge(`jobs:\n${other}${called}`)).toEqual([]);
  });

  it('finds the checkouts there are to check, so it can never pass over nothing', () => {
    const files = yamlFiles('workflows');
    const written = files.flatMap(
      ({ source }) => source.match(/^\s*(?:- )?uses:\s*['"]?actions\/checkout@/gm) ?? [],
    );
    expect(written.length).toBeGreaterThan(0);
    expect(checkouts(files)).toHaveLength(written.length);
  });

  it('every workflow job that checks out aborts a stalled fetch', () => {
    expect(
      offenders(yamlFiles('workflows')),
      `these jobs run actions/checkout without a working ${LIMIT} / ${TIME} (at most ${MAX_SECONDS} s), so a stalled fetch hangs until the job's timeout; add both to the workflow's top-level \`env\`, as ci.yml does`,
    ).toEqual([]);
  });

  it('no composite action checks out, so the workflow files are the whole population', () => {
    const found = yamlFiles('actions').filter(({ source }) =>
      ((parse(source) as { runs?: { steps?: Step[] } }).runs?.steps ?? []).some(isCheckout),
    );
    expect(found.map(({ name }) => name)).toEqual([]);
  });
});
