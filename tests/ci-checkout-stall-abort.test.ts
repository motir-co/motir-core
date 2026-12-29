import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
//
// That pair does not end every stall: a connection that never completes TLS is one,
// and a fetch hung for 20 minutes with both set (MOTIR-13719). So every job also runs
// a step BEFORE its first checkout that puts a wrapper in front of `git`, which ends a
// fetch after GIT_FETCH_TIMEOUT_SECONDS of wall-clock time. The step is the same text
// in every file, so the last describe can RUN it once, against a server that accepts
// a connection and says nothing.

const LIMIT = 'GIT_HTTP_LOW_SPEED_LIMIT';
const TIME = 'GIT_HTTP_LOW_SPEED_TIME';
/** A stall has to fail within about a minute, so three attempts fit a 10-minute job. */
const MAX_SECONDS = 60;
const WALL_CLOCK = 'GIT_FETCH_TIMEOUT_SECONDS';
/** One attempt is given up on within a few minutes. */
const MAX_WALL_CLOCK_SECONDS = 300;
const BOUND_STEP = 'Bound every git fetch by wall-clock time';

type Env = Record<string, unknown>;
interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: unknown;
  'continue-on-error'?: unknown;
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

/** The script every copy of the bounding step has to be, read from `ci.yml`. */
const BOUND_SCRIPT = (
  parse(readFileSync(path.join(process.cwd(), '.github/workflows/ci.yml'), 'utf8')) as Workflow
).jobs?.['changes']?.steps?.find((step) => step.name === BOUND_STEP)?.run;

/** The step that bounds a later fetch: the shared script, always run, never excused. */
const isBound = (step: Step): boolean =>
  step.run !== undefined &&
  step.run === BOUND_SCRIPT &&
  step.if === undefined &&
  step['continue-on-error'] === undefined;

/** The jobs whose first checkout is not preceded by a working wall-clock bound. */
function unbounded(files: Source[]): string[] {
  return files.flatMap(({ name, source }) => {
    const workflow = parse(source) as Workflow;
    return Object.entries(workflow.jobs ?? {})
      .filter(([, { env, steps = [] }]) => {
        const checkout = steps.findIndex(isCheckout);
        if (checkout === -1) return false;
        const bound = steps.slice(0, checkout).find(isBound);
        const seconds = positive({ ...workflow.env, ...env, ...bound?.env }[WALL_CLOCK]);
        return !bound || seconds === null || seconds > MAX_WALL_CLOCK_SECONDS;
      })
      .map(([job]) => `${name}:${job}`);
  });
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

/** A one-job workflow with these steps before its checkout, as `unbounded` reads it. */
const judgeBound = (before: Step[], env: Env = { [WALL_CLOCK]: '180' }, after: Step[] = []) =>
  unbounded([
    {
      name: 'fixture.yml',
      source: JSON.stringify({
        env,
        jobs: { job: { steps: [...before, { uses: 'actions/checkout@v6' }, ...after] } },
      }),
    },
  ]);

describe('a checkout fetch is bounded by wall-clock time', () => {
  const bound: Step = { name: BOUND_STEP, run: BOUND_SCRIPT };

  it('names a job with no bounding step, or one that comes after the checkout', () => {
    expect(judgeBound([bound])).toEqual([]);
    expect(judgeBound([{ run: 'echo hi' }, bound])).toEqual([]);
    expect(judgeBound([])).toEqual(['fixture.yml:job']);
    expect(judgeBound([], undefined, [bound])).toEqual(['fixture.yml:job']);
  });

  it('names a job whose bounding step differs, or may not run', () => {
    for (const step of [
      { ...bound, run: 'echo hi' },
      { ...bound, if: 'false' },
      { ...bound, 'continue-on-error': true },
    ]) {
      expect(judgeBound([step])).toEqual(['fixture.yml:job']);
    }
  });

  it('names a job whose limit is missing, not a positive number, or too long', () => {
    for (const env of [
      {},
      { [WALL_CLOCK]: '0' },
      { [WALL_CLOCK]: '3m' },
      { [WALL_CLOCK]: '1200' },
    ]) {
      expect(judgeBound([bound], env)).toEqual(['fixture.yml:job']);
    }
  });

  it('every workflow job that checks out bounds its fetches first', () => {
    expect(BOUND_SCRIPT).toBeTruthy();
    expect(
      unbounded(yamlFiles('workflows')),
      `these jobs run actions/checkout without the "${BOUND_STEP}" step before it, or without a ${WALL_CLOCK} of at most ${MAX_WALL_CLOCK_SECONDS}; copy both from ci.yml (\`- *bound-git-fetch\` in a file that already defines the anchor)`,
    ).toEqual([]);
  });
});

describe('the bounding step, run', () => {
  const LIMIT_SECONDS = 2;
  let dir: string;
  let servers: Server[];
  let sockets: Socket[];
  let env: NodeJS.ProcessEnv;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' });

  /** Run a command without blocking, because the server it talks to is in this process. */
  function run(command: string, args: string[], cwd: string) {
    return new Promise<{ code: number | null; stderr: string; ms: number }>((resolve, reject) => {
      const started = Date.now();
      const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr, ms: Date.now() - started }));
    });
  }

  /** checkout's own fetch, and its rule: a failed attempt is made again, three in all. */
  async function checkoutFetch(cwd: string) {
    const attempts = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const args = ['-c', 'protocol.version=2', 'fetch', '--no-tags', '--prune', '--depth=1'];
      attempts.push(await run('git', [...args, 'origin', '+main:refs/remotes/origin/main'], cwd));
      if (attempts.at(-1)?.code === 0) break;
    }
    return attempts;
  }

  /** `git http-backend` as a CGI program: a real smart-HTTP git server. */
  function backend(root: string) {
    return (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'https://localhost');
      const cgi = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
          GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
        },
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      req.pipe(cgi.stdin);
      const chunks: Buffer[] = [];
      cgi.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      cgi.on('close', () => {
        const out = Buffer.concat(chunks);
        const split = out.indexOf('\r\n\r\n');
        for (const line of out.subarray(0, split).toString().split('\r\n')) {
          const colon = line.indexOf(':');
          const [key, value] = [line.slice(0, colon), line.slice(colon + 1).trim()];
          if (key === 'Status') res.statusCode = parseInt(value, 10);
          else res.setHeader(key, value);
        }
        res.end(out.subarray(split + 4));
      });
    };
  }

  /** Accepts every connection, and says nothing on the first `silent` of them. */
  async function serve(silent: number): Promise<{ url: string; connections: () => number }> {
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      // prettier-ignore
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert],
      { stdio: 'ignore' },
    );
    const https = createHttpsServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      backend(dir),
    );
    let seen = 0;
    const front = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      seen += 1;
      if (seen > silent) https.emit('connection', socket);
    });
    servers.push(front);
    await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
    const { port } = front.address() as AddressInfo;
    return { url: `https://127.0.0.1:${port}/origin`, connections: () => seen };
  }

  /** An empty repository pointed at `url`, as checkout has it when it fetches. */
  function clientOf(url: string): string {
    const client = path.join(dir, 'client');
    git(dir, 'init', '-q', client);
    git(client, 'remote', 'add', 'origin', url);
    return client;
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bounded-git-'));
    servers = [];
    sockets = [];
    env = {
      ...process.env,
      // In CI this suite's own job has already run the step, so `git` is a wrapper
      // there. Take it off: the step under test must find the real one, as a fresh
      // runner's does. A wrapper around a wrapper leaves git running when it gives up.
      PATH: (process.env['PATH'] ?? '')
        .split(path.delimiter)
        .filter((entry) => path.basename(entry) !== 'bounded-git')
        .join(path.delimiter),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_SSL_NO_VERIFY: '1',
      // The server is this process, so no proxy may stand in front of it.
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
      // Both set, as in every workflow: they do not end this stall.
      [LIMIT]: '1000',
      [TIME]: '60',
    };
    const origin = path.join(dir, 'origin');
    git(dir, 'init', '-q', '-b', 'main', origin);
    // prettier-ignore
    git(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');

    // The step, exactly as the runner runs it, and what GITHUB_PATH does afterwards.
    const githubPath = path.join(dir, 'github-path');
    writeFileSync(githubPath, '');
    execFileSync('bash', ['-e', '-c', BOUND_SCRIPT ?? 'exit 1'], {
      env: {
        ...env,
        RUNNER_TEMP: dir,
        GITHUB_PATH: githubPath,
        [WALL_CLOCK]: String(LIMIT_SECONDS),
      },
    });
    env['PATH'] = `${readFileSync(githubPath, 'utf8').trim()}:${env['PATH']}`;
  });

  afterEach(() => {
    for (const socket of sockets) socket.destroy();
    for (const server of servers) server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives up on a server that never completes TLS, and the second attempt succeeds', async () => {
    const server = await serve(1);
    const client = clientOf(server.url);

    const attempts = await checkoutFetch(client);

    expect(attempts.map(({ code }) => code)).toEqual([124, 0]);
    expect(attempts[0]?.ms).toBeGreaterThanOrEqual(LIMIT_SECONDS * 1000);
    expect(attempts[0]?.ms).toBeLessThan((LIMIT_SECONDS + 10) * 1000);
    expect(attempts[0]?.stderr).toContain(
      `::warning::git gave up on a fetch that had not finished after ${LIMIT_SECONDS}s`,
    );
    expect(git(client, 'log', '--format=%s', 'origin/main').trim()).toBe('first');
  }, 60_000);

  it('fails, rather than hangs, when every attempt stalls', async () => {
    const server = await serve(Infinity);
    const attempts = await checkoutFetch(clientOf(server.url));
    expect(attempts.map(({ code }) => code)).toEqual([124, 124, 124]);
    expect(server.connections()).toBe(3);
  }, 60_000);

  it('passes a healthy fetch, its output and its own failure through', async () => {
    const server = await serve(0);
    const client = clientOf(server.url);
    expect((await checkoutFetch(client)).map(({ code }) => code)).toEqual([0]);

    const missing = await run('git', ['fetch', path.join(dir, 'nowhere')], client);
    expect(missing.code).toBe(128);
    expect(missing.stderr).not.toContain('::warning::');
  }, 60_000);

  it('bounds only fetch and ls-remote, whatever options come first', async () => {
    const real = path.join(dir, 'slow-git');
    // Stands in for the real git: slower than the limit, whatever it is asked for.
    writeFileSync(real, `#!/usr/bin/env bash\nsleep ${LIMIT_SECONDS + 1}\n`, { mode: 0o755 });
    const wrapper = path.join(dir, 'bounded-git', 'git');
    writeFileSync(
      wrapper,
      readFileSync(wrapper, 'utf8').replace(/^real_git=.*$/m, `real_git=${real}`),
    );
    const codes = await Promise.all(
      [
        ['fetch'],
        ['-c', 'protocol.version=2', '-C', dir, '--no-pager', 'ls-remote', 'origin'],
        ['commit', '-m', 'fetch'],
        ['-c', 'alias.x=fetch', 'status'],
        ['--version'],
        ['-c'],
      ].map(async (args) => (await run('git', args, dir)).code),
    );
    expect(codes).toEqual([124, 124, 0, 0, 0, 0]);
  }, 60_000);
});
