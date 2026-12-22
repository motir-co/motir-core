import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  MOTIR_ON_DEMAND_RUNNER_LABEL,
  MOTIR_RUNNER_LABEL,
  MOTIR_RUNNER_VARIABLE,
} from '@/lib/ciFleet/config';
import { judgeJob, requestsFleetRunner } from '@/lib/ciFleet/jobCoverage';
import { parseWorkflows } from '@/lib/ciFleet/workflowJobs';

// EVERY motir-core JOB REQUESTS THE RUNNER SEAM (Story MOTIR-8699 · MOTIR-8704).
//
// A job's `runs-on` is what moves it onto the fleet: the platform switch writes
// the `MOTIR_RUNNER` org variable on `moooon-B-V`, and only a job that asks for
// `${{ vars.MOTIR_RUNNER || 'ubuntu-latest' }}` follows it. A job added later
// with a bare `ubuntu-latest` would silently opt out of the switch, so this
// guard reads every workflow and names the file and job that does.

const WORKFLOWS = path.join(process.cwd(), '.github', 'workflows');
const SEAM = `\${{ vars.${MOTIR_RUNNER_VARIABLE} || 'ubuntu-latest' }}`;
// A job that runs on the merge queue asks for on-demand capacity on THAT event only
// (MOTIR-13235): AWS taking back a Spot machine mid-run fails the job, fails
// `CI complete` and removes a healthy pull request from the queue. Pull request
// and push runs keep the plain seam, and so Spot.
const QUEUE_SEAM = `\${{ vars.${MOTIR_RUNNER_VARIABLE} && (github.event_name == 'merge_group' && fromJSON(format('["{0}","${MOTIR_ON_DEMAND_RUNNER_LABEL}"]', vars.${MOTIR_RUNNER_VARIABLE})) || vars.${MOTIR_RUNNER_VARIABLE}) || 'ubuntu-latest' }}`;
// The deploy job asks for on-demand capacity on every event.
const ON_DEMAND_SEAM = `\${{ vars.${MOTIR_RUNNER_VARIABLE} && fromJSON(format('["{0}","${MOTIR_ON_DEMAND_RUNNER_LABEL}"]', vars.${MOTIR_RUNNER_VARIABLE})) || 'ubuntu-latest' }}`;

/**
 * Split a workflow's `jobs:` mapping into { jobId → body }. Job ids sit at
 * exactly two spaces of indentation. (A local copy of the helper in
 * `ci-complete-gate.test.ts` — see that file for why the CI guards each carry
 * their own rather than share one.)
 */
function jobsOf(yaml: string): Map<string, string> {
  const lines = yaml.split('\n');
  const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  const jobs = new Map<string, string>();
  if (jobsAt === -1) return jobs;
  let current: string | null = null;
  let body: string[] = [];
  for (const line of lines.slice(jobsAt + 1)) {
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      if (current) jobs.set(current, body.join('\n'));
      current = header[1]!;
      body = [];
      continue;
    }
    if (line.trim() !== '' && !/^\s/.test(line)) break;
    body.push(line);
  }
  if (current) jobs.set(current, body.join('\n'));
  return jobs;
}

/** The job's own `runs-on` value (its direct key, four spaces in), ignoring
 *  comments; null for a reusable-workflow call or a job without one. */
function runsOnOf(body: string): string | null {
  for (const line of body.split('\n')) {
    const m = /^ {4}runs-on:\s*(.+?)\s*$/.exec(line);
    if (m) return m[1]!.replace(/\s+#.*$/, '');
  }
  return null;
}

/** Every job that requests a bare GitHub-hosted `ubuntu-latest`, as `file:job`. */
function offenders(files: Array<{ name: string; source: string }>): string[] {
  const found: string[] = [];
  for (const { name, source } of files) {
    for (const [job, body] of jobsOf(source)) {
      const runsOn = runsOnOf(body);
      if (runsOn !== null && /^['"]?ubuntu-latest['"]?$/.test(runsOn)) {
        found.push(`${name}:${job}`);
      }
    }
  }
  return found;
}

function workflowFiles(): Array<{ name: string; source: string }> {
  return readdirSync(WORKFLOWS)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((name) => ({ name, source: readFileSync(path.join(WORKFLOWS, name), 'utf8') }));
}

describe('the runs-on seam', () => {
  it('the predicate names a bare ubuntu-latest job, and passes a seam job and a uses: job', () => {
    const fixture = [
      'on: push',
      'jobs:',
      '  bare:',
      '    runs-on: ubuntu-latest',
      '    steps: []',
      '  quoted:',
      "    runs-on: 'ubuntu-latest'",
      '  seam:',
      `    runs-on: ${SEAM}`,
      '  called:',
      '    uses: ./.github/workflows/other.yml',
      '  # a comment that says runs-on: ubuntu-latest is not a job',
      '',
    ].join('\n');
    expect(offenders([{ name: 'fixture.yml', source: fixture }])).toEqual([
      'fixture.yml:bare',
      'fixture.yml:quoted',
    ]);
  });

  it('finds workflows to check, so it can never pass over nothing', () => {
    const files = workflowFiles();
    expect(files.length).toBeGreaterThan(0);
    const seamJobs = files.flatMap(({ source }) =>
      [...jobsOf(source).values()].filter((body) => runsOnOf(body) === SEAM),
    );
    expect(seamJobs.length).toBeGreaterThan(0);
  });

  it('no motir-core job requests a bare ubuntu-latest', () => {
    const found = offenders(workflowFiles());
    expect(
      found,
      `these jobs request a bare ubuntu-latest and so ignore the fleet switch; use \`runs-on: ${SEAM}\``,
    ).toEqual([]);
  });

  it('the seam names the variable and never hard-codes the fleet label', () => {
    expect(SEAM).toBe("${{ vars.MOTIR_RUNNER || 'ubuntu-latest' }}");
    for (const { name, source } of workflowFiles()) {
      // A whole token only: a path like `motir-runner-prepare.sh` is not the label.
      const label = new RegExp(`(?<![\\w-])${MOTIR_RUNNER_LABEL}(?![\\w-])`);
      expect(label.test(source), `${name} names ${MOTIR_RUNNER_LABEL}`).toBe(false);
    }
  });
});

// EVERY JOB THE MERGE QUEUE RUNS ASKS FOR ON-DEMAND CAPACITY (MOTIR-13235).

/** What GitHub resolves a seam expression to for an event and a `MOTIR_RUNNER`
 *  value ('' = unset). `a && b || c` is `b` when `a` is truthy, else `c`. */
function resolveRunsOn(expression: string, event: string, motirRunner: string): unknown {
  if (expression !== SEAM && expression !== QUEUE_SEAM && expression !== ON_DEMAND_SEAM) {
    throw new Error(`runs-on is not a seam this guard knows: ${expression}`);
  }
  if (motirRunner === '') return 'ubuntu-latest';
  if (expression === SEAM || (expression === QUEUE_SEAM && event !== 'merge_group')) {
    return motirRunner;
  }
  return [motirRunner, MOTIR_ON_DEMAND_RUNNER_LABEL];
}

/** The triggers a workflow declares under `on:`. */
function triggersOf(source: string): string[] {
  const doc = parse(source) as { on?: unknown; true?: unknown } | null;
  const on = doc?.on ?? doc?.true;
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.map(String);
  return on !== null && typeof on === 'object' ? Object.keys(on) : [];
}

/** The local reusable workflows a workflow's jobs call (`uses: ./.github/workflows/x.yml`). */
function calledWorkflows(source: string): string[] {
  return [...source.matchAll(/^ {4}uses:\s*\.\/\.github\/workflows\/([\w.-]+\.ya?ml)\s*$/gm)].map(
    (m) => m[1]!,
  );
}

/** The workflow files a `merge_group` event runs: those triggered on it, and every local
 *  reusable workflow they call, however deep — a called workflow sees the caller's event. */
function queueWorkflowNames(files: Array<{ name: string; source: string }>): Set<string> {
  const byName = new Map(files.map((f) => [f.name, f.source]));
  const reached = new Set(
    files.filter((f) => triggersOf(f.source).includes('merge_group')).map((f) => f.name),
  );
  const pending = [...reached];
  while (pending.length > 0) {
    for (const callee of calledWorkflows(byName.get(pending.pop()!) ?? '')) {
      if (!reached.has(callee) && byName.has(callee)) {
        reached.add(callee);
        pending.push(callee);
      }
    }
  }
  return reached;
}

describe('the merge queue asks for on-demand capacity (MOTIR-13235)', () => {
  const files = workflowFiles();
  const queue = queueWorkflowNames(files);

  it('finds the workflows the queue runs: ci.yml, the acceptance lane and what ci.yml calls', () => {
    expect([...queue].sort()).toEqual([
      'acceptance-tests.yml',
      'ci.yml',
      'runner-image.yml',
      'sandbox-images.yml',
      'scip-upload.yml',
    ]);
  });

  it('resolves on-demand on merge_group only, and ubuntu-latest with MOTIR_RUNNER unset', () => {
    expect(resolveRunsOn(QUEUE_SEAM, 'merge_group', 'fleet')).toEqual([
      'fleet',
      MOTIR_ON_DEMAND_RUNNER_LABEL,
    ]);
    for (const event of ['pull_request', 'push', 'schedule', 'workflow_dispatch']) {
      expect(resolveRunsOn(QUEUE_SEAM, event, 'fleet')).toBe('fleet');
    }
    for (const event of ['merge_group', 'pull_request', 'push']) {
      expect(resolveRunsOn(QUEUE_SEAM, event, '')).toBe('ubuntu-latest');
    }
    expect(resolveRunsOn(SEAM, 'merge_group', 'fleet')).toBe('fleet');
    expect(() => resolveRunsOn('ubuntu-latest', 'push', '')).toThrow(/not a seam/);
  });

  it('every job of a workflow the queue runs asks for on-demand capacity on merge_group', () => {
    const found: string[] = [];
    for (const { name, source } of files.filter((f) => queue.has(f.name))) {
      for (const [job, body] of jobsOf(source)) {
        const runsOn = runsOnOf(body);
        if (runsOn === null) continue; // a reusable-workflow call; its callee is checked itself
        if (runsOn !== QUEUE_SEAM && runsOn !== ON_DEMAND_SEAM) found.push(`${name}:${job}`);
      }
    }
    expect(
      found,
      `these jobs run on merge_group without asking for on-demand capacity, so a Spot reclaim can remove a healthy pull request from the queue; use \`runs-on: ${QUEUE_SEAM}\``,
    ).toEqual([]);
  });

  it('every job of a workflow the queue does not run keeps the plain seam, as before', () => {
    const found: string[] = [];
    for (const { name, source } of files.filter((f) => !queue.has(f.name))) {
      for (const [job, body] of jobsOf(source)) {
        const runsOn = runsOnOf(body);
        if (runsOn !== null && runsOn !== SEAM && runsOn !== ON_DEMAND_SEAM) {
          found.push(`${name}:${job}`);
        }
      }
    }
    expect(found).toEqual([]);
  });

  it('on every other event a queue job resolves exactly as the plain seam did', () => {
    for (const { name, source } of files.filter((f) => queue.has(f.name))) {
      for (const [job, body] of jobsOf(source)) {
        const runsOn = runsOnOf(body);
        if (runsOn === null) continue;
        for (const event of ['pull_request', 'push']) {
          const expected = runsOn === ON_DEMAND_SEAM ? [MOTIR_ON_DEMAND_RUNNER_LABEL] : [];
          expect(resolveRunsOn(runsOn, event, 'fleet'), `${name}:${job} on ${event}`).toEqual(
            expected.length > 0 ? ['fleet', ...expected] : 'fleet',
          );
        }
        expect(resolveRunsOn(runsOn, 'merge_group', ''), `${name}:${job}`).toBe('ubuntu-latest');
      }
    }
  });

  it('the fleet job coverage judges a queue job exactly as it judged the plain seam', () => {
    const set = parseWorkflows(
      files.map(({ name, source }) => ({ path: `.github/workflows/${name}`, text: source })),
    );
    const queued = set.jobs.filter(
      (j) => j.runsOn === QUEUE_SEAM && queue.has(j.workflow.split('/').pop()!),
    );
    expect(queued.length).toBeGreaterThan(0);
    const tools = new Set(['bash', 'sh', 'git', 'echo']);
    for (const job of queued) {
      expect(requestsFleetRunner(job.runsOn), `${job.workflow}:${job.jobId}`).toBe(true);
      expect(judgeJob(job, tools, () => undefined, set.localActions)).toEqual({
        ...judgeJob({ ...job, runsOn: SEAM }, tools, () => undefined, set.localActions),
        runsOn: QUEUE_SEAM,
      });
    }
  });
});
