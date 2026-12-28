import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeFakeDocker } from '../helpers/scipUploadFakeDocker';

// The SCIP upload script (Story MOTIR-12262 · MOTIR-12341), driven as the REAL script
// with bash against a stub code-graph host served from this test. The script is run
// by an awaited async `spawn`, never `execFileSync`: a synchronous child would block
// this process's event loop, and with it the stub host the script is talking to.
//
// The index is built in the code graph's own image (MOTIR-12850): the script reads
// the indexer's image and commands from the stub host and runs them through
// `docker`. The docker here is the stand-in on MOTIR_SCIP_DOCKER
// (`tests/helpers/scipUploadFakeDocker.ts`) that records each call and, for `run`,
// runs the container's command locally, so the steps' real effects and refusals are
// what the script sees.

const SCRIPT = join(process.cwd(), 'scripts/scip-upload/scip-upload.sh');
const TOKEN = 'cgk_upload_secret_token_9f8e7d6c5b4a';
const COMMIT = 'c'.repeat(40);
const REPO = '7f3c2a10-0000-4000-8000-000000000001';
const UPLOAD = '9b1d0c22-0000-4000-8000-000000000002';
const BYTES = Buffer.from([0x0a, 0x05, 0x01, 0x02, 0x03, 0xff, 0x00, 0x7f]);
const IMAGE = `ghcr.io/motir-co/motir-codegraph-indexers@sha256:${'a'.repeat(64)}`;

interface Recipe {
  id: string;
  needs: string[];
  command: string;
}
/** What the stub host answers for the indexer read. */
const described = (over: Record<string, unknown> = {}): Answer => ({
  status: 200,
  body: {
    repositoryId: REPO,
    indexer: 'scip-typescript',
    version: '0.6.2',
    imageRevision: 4,
    tag: 'scip-typescript-0.6.2-r4',
    image: IMAGE,
    recipes: [
      { id: 'pnpm-install', needs: ['pnpm-lock.yaml'], command: 'echo pnpm-install >> steps' },
      {
        id: 'pnpm-workspace',
        needs: ['pnpm-lock.yaml', 'pnpm-workspace.yaml'],
        command: 'echo pnpm-workspace >> steps',
      },
      { id: 'npm-ci', needs: ['package-lock.json'], command: 'echo npm-ci >> steps' },
      { id: 'npm-install', needs: [], command: 'echo npm-install >> steps' },
    ] satisfies Recipe[],
    buildCommand: null,
    emitCommand: 'echo emit >> steps; cp seed.scip index.scip',
    ...over,
  },
});

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  authorization: string | undefined;
  contentType: string | undefined;
  body: Buffer;
}
type Answer = { status: number; body?: unknown } | 'drop';

let dir: string;
let server: Server;
let host: string;
let seen: Seen[];
/** Answers for the upload POST, in order; the last one repeats. */
let uploads: Answer[];
/** Answers for the indexer read, in order; the last one repeats. */
let indexers: Answer[];
/** Answers for the needed read (MOTIR-12858), in order; the last one repeats. */
let needed: Answer[];
let docker: string;
let dockerLog: string;

function next(queue: Answer[]): Answer {
  return queue.length > 1 ? queue.shift()! : queue[0]!;
}

function serve(req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://stub');
    seen.push({
      method: req.method ?? '',
      path: url.pathname,
      query: url.searchParams,
      authorization: req.headers['authorization'],
      contentType: req.headers['content-type'],
      body: Buffer.concat(chunks),
    });
    // Any other read — an upload's state — is one the script must never make
    // (MOTIR-12856): it is answered 500, and `stateReads()` must stay empty.
    const answer: Answer =
      req.method === 'POST'
        ? next(uploads)
        : url.pathname.includes('/scip-uploads/indexers/')
          ? next(indexers)
          : url.pathname.endsWith('/scip-uploads/needed')
            ? next(needed)
            : { status: 500 };
    if (answer === 'drop') {
      req.socket.destroy();
      return;
    }
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(answer.body === undefined ? '' : JSON.stringify(answer.body));
  });
}

const neededAnswer = (over: Record<string, unknown> = {}): Answer => ({
  status: 200,
  body: { state: 'needed', reason: 'inputs_changed', reusedRun: null, ...over },
});
const unchanged: Answer = {
  status: 200,
  body: { state: 'unchanged', reason: null, reusedRun: { runId: 'run-77' } },
};

const accepted: Answer = { status: 202, body: { uploadId: UPLOAD, state: 'accepted' } };

interface Run {
  code: number;
  out: string;
}

async function run(env: Record<string, string | undefined> = {}): Promise<Run> {
  const merged: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PATH: process.env['PATH'] ?? '',
    HOME: dir,
    MOTIR_SCIP_UPLOAD_TOKEN: TOKEN,
    MOTIR_CODEGRAPH_REPOSITORY_ID: REPO,
    MOTIR_CODEGRAPH_UPLOAD_URL: host,
    MOTIR_SCIP_COMMIT: COMMIT,
    MOTIR_SCIP_BRANCH: 'main',
    MOTIR_SCIP_DEFAULT_BRANCH: 'main',
    MOTIR_SCIP_EVENT: 'push',
    MOTIR_SCIP_INDEXER: 'scip-typescript',
    MOTIR_SCIP_ROOT: dir,
    MOTIR_SCIP_RETRY_SECONDS: '0',
    MOTIR_SCIP_RETRIES: '2',
    MOTIR_SCIP_WORKSPACE: dir,
    MOTIR_SCIP_DOCKER: docker,
    FAKE_DOCKER_LOG: dockerLog,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [SCRIPT], { env: merged, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

/** The lines the script itself printed (its index command's output aside). */
const lines = (r: Run) => r.out.trim().split('\n');
/** Every docker call, as its argument list. */
const dockerCalls = (): string[][] => {
  try {
    return readFileSync(dockerLog, 'utf8')
      .trimEnd()
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => l.split('\t'));
  } catch {
    return [];
  }
};
/** The steps the container ran, in order. */
const steps = (): string[] => {
  try {
    return readFileSync(join(dir, 'steps'), 'utf8').trim().split('\n');
  } catch {
    return [];
  }
};
const realpathOf = (p: string) => realpathSync(p);
const indexerReads = () => seen.filter((s) => s.path.includes('/scip-uploads/indexers/'));
/** Every read of an upload's state — the poll MOTIR-12856 removed. */
const neededReads = () => seen.filter((s) => s.path.endsWith('/scip-uploads/needed'));
const stateReads = () =>
  seen.filter(
    (s) =>
      s.method === 'GET' &&
      !s.path.includes('/scip-uploads/indexers/') &&
      !s.path.endsWith('/scip-uploads/needed'),
  );

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scip-upload-'));
  writeFileSync(join(dir, 'seed.scip'), BYTES);
  const bin = mkdtempSync(join(tmpdir(), 'scip-upload-bin-'));
  docker = writeFakeDocker(bin);
  dockerLog = join(bin, 'calls.log');
  seen = [];
  uploads = [accepted];
  indexers = [described()];
  needed = [neededAnswer()];
  server = createServer(serve);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(docker, '..'), { recursive: true, force: true });
});

describe('a default-branch run', () => {
  it('uploads the file once with the commit, indexer and root, and exits 0 once it is accepted, without polling', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(lines(r).at(-1)).toBe(
      `accepted: upload ${UPLOAD} is accepted for ${COMMIT} — the code graph ingests it from here`,
    );

    const posts = seen.filter((s) => s.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe(`/v1/repositories/${REPO}/scip-uploads`);
    expect(posts[0]!.body.equals(BYTES)).toBe(true);
    expect(posts[0]!.contentType).toBe('application/octet-stream');
    expect(Object.fromEntries(posts[0]!.query)).toEqual({
      commit: COMMIT,
      indexer: 'scip-typescript',
      root: dir,
    });
    const gets = seen.filter((s) => s.method === 'GET');
    expect(gets.map((g) => g.path)).toEqual([
      `/v1/repositories/${REPO}/scip-uploads/indexers/scip-typescript`,
      `/v1/repositories/${REPO}/scip-uploads/needed`,
    ]);
    expect(stateReads()).toEqual([]);
    for (const s of seen) expect(s.authorization).toBe(`Bearer ${TOKEN}`);
    expect(r.out).not.toContain(TOKEN);
  });

  it('builds the index in the code graph’s image: pulls it by digest, runs install then emit as the sandbox user, hands the files back', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `indexing: scip-typescript in ${dir} with ${IMAGE} (recipe npm-install)`,
    );
    expect(steps()).toEqual(['npm-install', 'emit']);
    const calls = dockerCalls();
    expect(calls.map((c) => c[0])).toEqual(['pull', 'run', 'run']);
    expect(calls[0]).toEqual(['pull', '--quiet', '--platform', 'linux/amd64', IMAGE]);
    const step = calls[1]!;
    expect(step.slice(0, 7)).toEqual([
      'run',
      '--rm',
      '--platform',
      'linux/amd64',
      '--user',
      '10001:10001',
      '--env',
    ]);
    expect(step).toContain('HOME=/home/sandbox');
    expect(step).toContain('LANG=C.UTF-8');
    expect(step.join(' ')).toContain(
      `--volume ${realpathOf(dir)}:/src --workdir /src --entrypoint sh ${IMAGE} -c`,
    );
    // The files go back to this user, as root, in the same image.
    expect(calls[2]!.slice(0, 7)).toEqual([
      'run',
      '--rm',
      '--platform',
      'linux/amd64',
      '--user',
      '0:0',
      '--volume',
    ]);
    expect(calls[2]).toContain('chown');
  });

  it('never lets the token into the container', async () => {
    indexers = [
      described({
        emitCommand:
          'printf "%s" "${MOTIR_SCIP_UPLOAD_TOKEN:-no-token}" > seen-token; cp seed.scip index.scip',
      }),
    ];
    const r = await run();
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, 'seen-token'), 'utf8')).toBe('no-token');
    expect(readFileSync(dockerLog, 'utf8')).not.toContain(TOKEN);
  });

  it.each([
    [['package-lock.json'], 'npm-ci'],
    [['pnpm-lock.yaml'], 'pnpm-install'],
    // The most needs wins, whatever the declaration order.
    [['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package-lock.json'], 'pnpm-workspace'],
    [[], 'npm-install'],
  ])('picks the recipe the worker would for a root holding %j: %s', async (files, recipe) => {
    for (const f of files) writeFileSync(join(dir, f), '');
    const r = await run();
    expect(r.code).toBe(0);
    expect(steps()[0]).toBe(recipe);
    expect(r.out).toContain(`(recipe ${recipe})`);
  });

  it('a `needs` name that is a directory, not a file, does not make a recipe eligible', async () => {
    mkdirSync(join(dir, 'package-lock.json'));
    const r = await run();
    expect(steps()[0]).toBe('npm-install');
    expect(r.code).toBe(0);
  });

  it('ties go to the recipe declared first', async () => {
    indexers = [
      described({
        recipes: [
          { id: 'first', needs: [], command: 'echo first >> steps' },
          { id: 'second', needs: [], command: 'echo second >> steps' },
        ],
      }),
    ];
    const r = await run();
    expect(r.code).toBe(0);
    expect(steps()[0]).toBe('first');
  });

  it('runs MOTIR_SCIP_INSTALL_COMMAND in the recipe’s place', async () => {
    const r = await run({ MOTIR_SCIP_INSTALL_COMMAND: 'echo own-install >> steps' });
    expect(r.code).toBe(0);
    expect(steps()).toEqual(['own-install', 'emit']);
    expect(r.out).toContain('(MOTIR_SCIP_INSTALL_COMMAND)');
  });

  it('runs the build between the install and the emit when the indexer has one', async () => {
    indexers = [described({ buildCommand: 'echo build >> steps' })];
    const r = await run();
    expect(r.code).toBe(0);
    expect(steps()).toEqual(['npm-install', 'build', 'emit']);
  });

  it('runs the steps in a sub-root as the working directory, the whole checkout mounted', async () => {
    mkdirSync(join(dir, 'web', 'app'), { recursive: true });
    writeFileSync(join(dir, 'web', 'app', 'seed.scip'), BYTES);
    const r = await run({ MOTIR_SCIP_ROOT: join(dir, 'web', 'app') });
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, 'web', 'app', 'steps'), 'utf8').trim()).toBe('npm-install\nemit');
    expect(dockerCalls()[1]!.join(' ')).toContain(
      `--volume ${realpathOf(dir)}:/src --workdir /src/web/app`,
    );
  });

  it('replaces a stale index.scip, so a failed emit never uploads an old file', async () => {
    writeFileSync(join(dir, 'index.scip'), 'stale');
    indexers = [described({ emitCommand: 'true' })];
    const r = await run();
    expect(r.code).toBe(2);
    expect(lines(r).at(-1)).toContain('the emit wrote no SCIP file');
    expect(seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('still uploads when the files cannot be handed back, saying so', async () => {
    const r = await run({ FAKE_DOCKER_CHOWN_EXIT: '1' });
    expect(r.code).toBe(0);
    expect(r.out).toContain("warning: the checkout's files could not be handed back to this user");
  });

  // MOTIR-12856: the code graph's queue being busy is not the caller's failure.
  // The same file uploaded again is answered with the earlier upload in its own
  // state; any live state is a hand-over done, printed as it came.
  it.each(['accepted', 'ingesting', 'ingested'])(
    'an upload answered %s exits 0, printing the upload id and that state, with no state read',
    async (accepted) => {
      uploads = [{ status: 202, body: { uploadId: UPLOAD, state: accepted } }];
      const r = await run();
      expect(r.code).toBe(0);
      expect(lines(r).at(-1)).toBe(
        `accepted: upload ${UPLOAD} is ${accepted} for ${COMMIT} — the code graph ingests it from here`,
      );
      expect(stateReads()).toEqual([]);
    },
  );

  it('a 202 with no state is read as accepted', async () => {
    uploads = [{ status: 202, body: { uploadId: UPLOAD } }];
    const r = await run();
    expect(r.code).toBe(0);
    expect(lines(r).at(-1)).toMatch(new RegExp(`^accepted: upload ${UPLOAD} is accepted for `));
  });

  it('the wait and poll settings it no longer has change nothing, and no exit 3 is left', async () => {
    const r = await run({ MOTIR_SCIP_WAIT_SECONDS: 'soon', MOTIR_SCIP_POLL_SECONDS: '0' });
    expect(r.code).toBe(0);
    expect(stateReads()).toEqual([]);
    const source = readFileSync(SCRIPT, 'utf8');
    expect(source).not.toMatch(/MOTIR_SCIP_(WAIT|POLL)_SECONDS/);
    expect(source).not.toMatch(/\bexit 3\b/);
    expect(source).not.toMatch(/^#\s+3\s/m);
  });
});

describe('a refused request', () => {
  it('a revoked token prints 401 and unauthenticated, and exits 1', async () => {
    uploads = [
      {
        status: 401,
        body: { error: { code: 'unauthenticated', message: 'the credential is not valid' } },
      },
    ];
    const r = await run();
    expect(r.code).toBe(1);
    expect(lines(r).at(-1)).toBe(
      'refused: the upload answered HTTP 401 unauthenticated: the credential is not valid',
    );
    expect(r.out).not.toContain(TOKEN);
  });

  it.each([
    [400, 'unknown_indexer'],
    [403, 'credential_not_scoped'],
    [413, 'too_large'],
  ])('an upload answered %i %s exits 1 with no retry', async (status, code) => {
    uploads = [{ status, body: { error: { code, message: 'no' } } }];
    const r = await run();
    expect(r.code).toBe(1);
    expect(lines(r).at(-1)).toBe(`refused: the upload answered HTTP ${status} ${code}: no`);
    // One upload and no retry; the indexer and needed reads before it are the only other call.
    expect(seen.map((s) => s.method)).toEqual(['GET', 'GET', 'POST']);
  });

  it('an upload answered with an earlier upload of the same file, already refused, exits 1 with no state read', async () => {
    uploads = [{ status: 202, body: { uploadId: UPLOAD, state: 'refused' } }];
    const r = await run();
    expect(r.code).toBe(1);
    expect(lines(r).at(-1)).toBe(
      `refused: upload ${UPLOAD} is an earlier upload of the same file, which the code graph refused — read its reason at ${host}/v1/repositories/${REPO}/scip-uploads/${UPLOAD}`,
    );
    expect(stateReads()).toEqual([]);
  });

  it('a refusal with an unreadable body still names its status', async () => {
    uploads = [{ status: 500 }];
    const r = await run();
    expect(r.code).toBe(1);
    expect(lines(r).at(-1)).toBe('refused: the upload answered HTTP 500 unknown');
  });

  it('a 202 with no upload id exits 1', async () => {
    uploads = [{ status: 202, body: { state: 'accepted' } }];
    const r = await run();
    expect(r.code).toBe(1);
    expect(lines(r).at(-1)).toBe('refused: the upload answered 202 with no upload id');
  });
});

describe('the code graph’s own index, refused or failing (MOTIR-12850)', () => {
  it('an indexer the code graph does not serve exits 1, naming the code, with nothing run or uploaded', async () => {
    indexers = [
      {
        status: 404,
        body: { error: { code: 'indexer_not_found', message: 'No indexer scip-typescript.' } },
      },
    ];
    const r = await run();
    expect(r.code).toBe(1);
    expect(lines(r).at(-1)).toBe(
      'refused: the indexer read answered HTTP 404 indexer_not_found: No indexer scip-typescript.',
    );
    expect(dockerCalls()).toEqual([]);
    expect(seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('asks for the indexer by name, with the credential, under the repository', async () => {
    const r = await run({ MOTIR_SCIP_INDEXER: 'scip-go' });
    expect(r.code).toBe(0);
    expect(indexerReads().map((s) => [s.path, s.authorization])).toEqual([
      [`/v1/repositories/${REPO}/scip-uploads/indexers/scip-go`, `Bearer ${TOKEN}`],
    ]);
  });

  it('a registry the host cannot read (503) is retried, then exits 4 with nothing run', async () => {
    indexers = [{ status: 503 }];
    const r = await run();
    expect(r.code).toBe(4);
    expect(indexerReads()).toHaveLength(3);
    expect(dockerCalls()).toEqual([]);
  });

  it.each([
    [
      { image: 'ghcr.io/motir-co/motir-codegraph-indexers:scip-typescript-0.6.2-r4' },
      'named no image by digest',
    ],
    [{ image: null }, 'named no image by digest'],
    [{ emitCommand: null }, 'named no emit command'],
    [
      { recipes: [{ id: 'npm-ci', needs: ['package-lock.json'], command: 'true' }] },
      'named no install the root can run',
    ],
  ])('an answer %j exits 1: %s', async (over, message) => {
    indexers = [described(over)];
    const r = await run();
    expect(r.code).toBe(1);
    expect(lines(r).at(-1)).toBe(`refused: the indexer read ${message}`);
    expect(dockerCalls()).toEqual([]);
  });

  it.each([
    [{ MOTIR_SCIP_INSTALL_COMMAND: 'exit 4' }, 'the install failed (MOTIR_SCIP_INSTALL_COMMAND)'],
    [{ FAKE_DOCKER_RUN_EXIT: '125' }, 'the indexer image did not run (exit 125)'],
  ] as Array<[Record<string, string>, string]>)('%j exits 2: %s', async (env, message) => {
    const r = await run(env);
    expect(r.code).toBe(2);
    expect(lines(r).at(-1)).toBe(`error: ${message} — nothing was uploaded`);
    expect(seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it.each([
    [
      { recipes: [{ id: 'npm-install', needs: [], command: 'exit 1' }] },
      'the install failed (recipe npm-install)',
      [],
    ],
    [{ buildCommand: 'exit 1' }, 'the build failed', ['npm-install']],
    [{ emitCommand: 'echo emit >> steps; exit 1' }, 'the emit failed', ['npm-install', 'emit']],
  ] as Array<[Record<string, unknown>, string, string[]]>)(
    'a failing step stops the rest and exits 2: %s',
    async (over, message, ran) => {
      indexers = [described(over)];
      const r = await run();
      expect(r.code).toBe(2);
      expect(lines(r).at(-1)).toBe(`error: ${message} — nothing was uploaded`);
      expect(steps()).toEqual(ran);
      // The files are handed back even when a step failed.
      expect(dockerCalls().at(-1)).toContain('chown');
    },
  );

  it.each([
    [{ MOTIR_SCIP_DOCKER: 'no-such-docker-12850' }, 'docker is not installed'],
    [
      { MOTIR_SCIP_WORKSPACE: '/no/such/checkout' },
      "the workspace '/no/such/checkout' is not a directory",
    ],
    [{ MOTIR_SCIP_ROOT: '/' }, "the root '/' is not inside the checkout"],
  ] as Array<[Record<string, string>, string]>)(
    '%j exits 2 before any request: %s',
    async (env, message) => {
      const r = await run(env);
      expect(r.code).toBe(2);
      expect(lines(r).at(-1)).toContain(message);
      expect(seen).toEqual([]);
    },
  );
});

describe('the indexer image pull (MOTIR-13695)', () => {
  // The two messages motir-gateway's red uploads carried on 2026-12-28.
  const TIMEOUT =
    'Error response from daemon: Get "https://ghcr.io/v2/": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)';
  const pulls = () => dockerCalls().filter((c) => c[0] === 'pull');
  const count = (text: string, part: string) => text.split(part).length - 1;
  const posts = () => seen.filter((s) => s.method === 'POST');

  it('a pull that fails once and then succeeds lets the upload carry on', async () => {
    const r = await run({ FAKE_DOCKER_PULL_FAILS: '1', FAKE_DOCKER_PULL_ERROR: TIMEOUT });
    expect(r.code).toBe(0);
    expect(pulls()).toHaveLength(2);
    expect(count(r.out, TIMEOUT)).toBe(1);
    expect(r.out).toContain(
      `retrying: the indexer image ${IMAGE} could not be pulled — attempt 1 of 2 in 0s`,
    );
    expect(posts()).toHaveLength(1);
    expect(lines(r).at(-1)).toMatch(/^accepted: /);
  });

  it('a pull that always fails prints docker’s error for each attempt, then exits 4', async () => {
    const r = await run({ FAKE_DOCKER_PULL_EXIT: '1', FAKE_DOCKER_PULL_ERROR: TIMEOUT });
    expect(r.code).toBe(4);
    expect(pulls()).toHaveLength(3);
    expect(count(r.out, TIMEOUT)).toBe(3);
    expect(lines(r).at(-1)).toBe(
      `unreachable: the indexer image ${IMAGE} could not be pulled after 3 attempts — nothing was uploaded, re-run the job`,
    );
    expect(dockerCalls().map((c) => c[0])).not.toContain('run');
    expect(posts()).toEqual([]);
  });

  it('a failing pull that prints nothing is still retried, and says so with its exit code', async () => {
    const r = await run({ FAKE_DOCKER_PULL_EXIT: '7' });
    expect(r.code).toBe(4);
    expect(count(r.out, 'docker pull failed (exit 7) and printed no error')).toBe(3);
  });

  it('backs off, doubling the wait between attempts', async () => {
    const r = await run({
      FAKE_DOCKER_PULL_FAILS: '2',
      FAKE_DOCKER_PULL_ERROR: TIMEOUT,
      MOTIR_SCIP_RETRY_SECONDS: '1',
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain('attempt 1 of 2 in 1s');
    expect(r.out).toContain('attempt 2 of 2 in 2s');
  });

  it.each([
    'Error response from daemon: manifest unknown',
    'Error response from daemon: error from registry: denied',
    'Error response from daemon: Head "https://ghcr.io/v2/x/manifests/y": unauthorized: authentication required',
    `Error response from daemon: failed to resolve reference "${IMAGE}": ${IMAGE}: not found`,
    'no matching manifest for linux/amd64 in the manifest list entries',
  ])('a permanent refusal fails after one attempt with exit 2: %s', async (error) => {
    const r = await run({ FAKE_DOCKER_PULL_EXIT: '1', FAKE_DOCKER_PULL_ERROR: error });
    expect(r.code).toBe(2);
    expect(pulls()).toHaveLength(1);
    expect(count(r.out, error)).toBe(1);
    expect(lines(r).at(-1)).toBe(
      `error: the indexer image ${IMAGE} could not be pulled — nothing was uploaded`,
    );
    expect(posts()).toEqual([]);
  });

  it.each([
    'Error response from daemon: received unexpected HTTP status: 503 Service Unavailable',
    'Error response from daemon: Get "https://ghcr.io/v2/": read tcp 10.0.0.1:1->140.82.0.1:443: read: connection reset by peer',
    'Error response from daemon: Get "https://ghcr.io/v2/": dial tcp: lookup ghcr.io: no such host',
    'Error response from daemon: toomanyrequests: retry later',
  ])('a transient failure is retried: %s', async (error) => {
    const r = await run({ FAKE_DOCKER_PULL_FAILS: '1', FAKE_DOCKER_PULL_ERROR: error });
    expect(r.code).toBe(0);
    expect(pulls()).toHaveLength(2);
  });
});

describe('an unreachable code graph', () => {
  it.each([[503], [429]])('retries %i with backoff, then recovers', async (status) => {
    uploads = [{ status }, accepted];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain(`retrying: the code graph answered ${status} — attempt 1 of 2`);
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(2);
  });

  it('a 503 that never clears exits 4 and says to re-run', async () => {
    uploads = [{ status: 503 }];
    const r = await run();
    expect(r.code).toBe(4);
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(3);
    expect(lines(r).at(-1)).toBe(
      `unreachable: the code graph at ${host} could not be reached (last answer: 503) — re-run the job`,
    );
  });

  it('a dropped connection on the upload is retried and, still failing, exits 4', async () => {
    uploads = ['drop'];
    const r = await run();
    expect(r.code).toBe(4);
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(3);
    expect(lines(r).at(-1)).toMatch(/\(last answer: no connection\) — re-run the job$/);
  });

  it('no listener at all exits 4, never 0', async () => {
    const r = await run({ MOTIR_CODEGRAPH_UPLOAD_URL: 'http://127.0.0.1:1' });
    expect(r.code).toBe(4);
    expect(r.out).not.toContain(TOKEN);
  });
});

describe('skipped runs — no index, no request, exit 0', () => {
  it.each(['pull_request', 'pull_request_target'])('a %s event', async (event) => {
    const r = await run({
      MOTIR_SCIP_EVENT: event,
      MOTIR_SCIP_BRANCH: 'feature/x',
      MOTIR_SCIP_UPLOAD_TOKEN: '',
    });
    expect(r.code).toBe(0);
    expect(lines(r)).toEqual([
      `skipped: a ${event} run on branch 'feature/x' — only the default branch is uploaded`,
    ]);
    expect(seen).toEqual([]);
  });

  it('a branch that is not the default branch', async () => {
    const r = await run({ MOTIR_SCIP_BRANCH: 'release' });
    expect(r.code).toBe(0);
    expect(lines(r)).toEqual([
      "skipped: branch 'release' is not the default branch 'main' — only the default branch is uploaded",
    ]);
    expect(seen).toEqual([]);
  });
});

describe('a repository not configured for upload (MOTIR-12378)', () => {
  const NOT_CONFIGURED =
    'skipped: not configured for SCIP upload — neither MOTIR_SCIP_UPLOAD_TOKEN nor MOTIR_CODEGRAPH_REPOSITORY_ID is set, so nothing was indexed or uploaded';

  it.each([
    ['unset', { MOTIR_SCIP_UPLOAD_TOKEN: undefined, MOTIR_CODEGRAPH_REPOSITORY_ID: undefined }],
    ['empty', { MOTIR_SCIP_UPLOAD_TOKEN: '', MOTIR_CODEGRAPH_REPOSITORY_ID: '' }],
  ] as Array<[string, Record<string, string | undefined>]>)(
    'with the token and repository id both %s, a default-branch run skips green before indexing',
    async (_, env) => {
      const r = await run(env);
      expect(r.code).toBe(0);
      expect(lines(r)).toEqual([NOT_CONFIGURED]);
      expect(seen).toEqual([]);
    },
  );

  it('skips even with only the upload host variable set', async () => {
    const r = await run({ MOTIR_SCIP_UPLOAD_TOKEN: '', MOTIR_CODEGRAPH_REPOSITORY_ID: '' });
    expect(r.code).toBe(0);
    expect(lines(r)).toEqual([NOT_CONFIGURED]);
  });

  it('a pull request on an unconfigured repository still prints the pull-request skip', async () => {
    const r = await run({
      MOTIR_SCIP_EVENT: 'pull_request',
      MOTIR_SCIP_UPLOAD_TOKEN: '',
      MOTIR_CODEGRAPH_REPOSITORY_ID: '',
    });
    expect(r.code).toBe(0);
    expect(lines(r)).toEqual([
      "skipped: a pull_request run on branch 'main' — only the default branch is uploaded",
    ]);
  });

  it('the variables without the secret is drift, not "not configured": it fails red naming the secret', async () => {
    const r = await run({ MOTIR_SCIP_UPLOAD_TOKEN: '' });
    expect(r.code).toBe(2);
    expect(lines(r)).toEqual([
      "error: MOTIR_SCIP_UPLOAD_TOKEN is not set but MOTIR_CODEGRAPH_REPOSITORY_ID is — the upload secret is missing: on a Motir-hosted repository Motir's hourly credential maintenance re-installs it, on an imported one mint an upload credential in Motir's Repositories room",
    ]);
    expect(seen).toEqual([]);
  });

  it('the token without the repository id still fails red naming the id', async () => {
    const r = await run({ MOTIR_CODEGRAPH_REPOSITORY_ID: undefined });
    expect(r.code).toBe(2);
    expect(lines(r)).toEqual(['error: MOTIR_CODEGRAPH_REPOSITORY_ID is not set']);
    expect(seen).toEqual([]);
    expect(r.out).not.toContain(TOKEN);
  });
});

describe('configuration errors — exit 2 before any request', () => {
  it.each([
    [{ MOTIR_SCIP_BRANCH: undefined }, 'MOTIR_SCIP_BRANCH is not set'],
    [{ MOTIR_SCIP_DEFAULT_BRANCH: '' }, 'MOTIR_SCIP_DEFAULT_BRANCH is not set'],
    [{ MOTIR_SCIP_UPLOAD_TOKEN: undefined }, 'MOTIR_SCIP_UPLOAD_TOKEN is not set'],
    [{ MOTIR_CODEGRAPH_REPOSITORY_ID: '' }, 'MOTIR_CODEGRAPH_REPOSITORY_ID is not set'],
    [{ MOTIR_CODEGRAPH_REPOSITORY_ID: '../x' }, 'is not a repository id'],
    [{ MOTIR_SCIP_COMMIT: 'C'.repeat(40) }, 'MOTIR_SCIP_COMMIT must be the run'],
    [{ MOTIR_SCIP_COMMIT: 'abc123' }, 'MOTIR_SCIP_COMMIT must be the run'],
    [{ MOTIR_SCIP_INDEXER: undefined }, 'MOTIR_SCIP_INDEXER is not set'],
    [{ MOTIR_SCIP_INDEXER: 'Bad Name' }, 'is not an indexer name'],
    [{ MOTIR_CODEGRAPH_UPLOAD_URL: 'http://evil.example' }, 'must be an https:// host'],
    [{ MOTIR_CODEGRAPH_UPLOAD_URL: 'https://cg.example/v1' }, 'must be an https:// host'],
    [{ MOTIR_SCIP_RETRIES: 'soon' }, 'the retry settings must be whole numbers'],
    [{ MOTIR_SCIP_RETRY_SECONDS: '1.5' }, 'the retry settings must be whole numbers'],
    [{ MOTIR_SCIP_ROOT: '/no/such/root' }, "the root '/no/such/root' is not a directory"],
  ] as Array<[Record<string, string | undefined>, string]>)(
    '%j names what is wrong',
    async (env, message) => {
      const r = await run(env);
      expect(r.code).toBe(2);
      expect(lines(r).at(-1)).toMatch(/^error: /);
      expect(lines(r).at(-1)).toContain(message);
      expect(seen).toEqual([]);
      expect(r.out).not.toContain(TOKEN);
    },
  );

  it('an empty file the emit wrote is never uploaded', async () => {
    indexers = [described({ emitCommand: ': > index.scip' })];
    const r = await run();
    expect(r.code).toBe(2);
    expect(lines(r).at(-1)).toContain('is empty');
    expect(seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('defaults the host to the public code graph, which this test never reaches', async () => {
    // Proved by refusing on an unset repository id first: the default host is set,
    // and no request is made to it here.
    const r = await run({
      MOTIR_CODEGRAPH_UPLOAD_URL: undefined,
      MOTIR_CODEGRAPH_REPOSITORY_ID: '',
    });
    expect(r.code).toBe(2);
    expect(readFileSync(SCRIPT, 'utf8')).toContain('host="${host:-https://codegraph.motir.co}"');
  });
});

describe('the needed check (MOTIR-12858)', () => {
  it('asks for the commit, indexer, root and the indexer read’s version, after the indexer read', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    const reads = neededReads();
    expect(reads).toHaveLength(1);
    expect(Object.fromEntries(reads[0]!.query)).toEqual({
      commit: COMMIT,
      indexer: 'scip-typescript',
      root: dir,
      version: '0.6.2',
    });
    expect(reads[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen.indexOf(reads[0]!)).toBeGreaterThan(seen.indexOf(indexerReads()[0]!));
    expect(r.out).toContain('build needed: inputs_changed');
  });

  it('unchanged: prints the skip, exits 0, and runs no docker and no upload', async () => {
    needed = [unchanged];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain('skipped: inputs unchanged since run-77');
    expect(dockerCalls()).toEqual([]);
    expect(steps()).toEqual([]);
    expect(seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('needed: indexes and uploads as before', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(steps()).toEqual(['npm-install', 'emit']);
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(1);
  });

  it.each([404, 400, 403, 500])(
    'a refused needed read (HTTP %i) builds and uploads anyway, saying why',
    async (status) => {
      needed = [{ status, body: { error: { code: 'whatever' } } }];
      const r = await run();
      expect(r.code).toBe(0);
      expect(r.out).toContain(
        `the needed check answered HTTP ${status} whatever — building anyway`,
      );
      expect(steps()).toEqual(['npm-install', 'emit']);
      expect(seen.filter((s) => s.method === 'POST')).toHaveLength(1);
    },
  );

  it('an unreachable needed read, after retries, builds and uploads anyway', async () => {
    needed = ['drop'];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain('the needed check could not be reached');
    expect(neededReads()).toHaveLength(3);
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(1);
  });

  it('a 503 is retried, then an unchanged answer skips', async () => {
    needed = [{ status: 503 }, unchanged];
    const r = await run();
    expect(r.code).toBe(0);
    expect(neededReads()).toHaveLength(2);
    expect(r.out).toContain('skipped: inputs unchanged');
    expect(dockerCalls()).toEqual([]);
  });

  it('deferred: prints the skip with the gap end, exits 0, and runs no pull, no run and no upload', async () => {
    needed = [
      {
        status: 200,
        body: {
          state: 'deferred',
          reason: null,
          reusedRun: null,
          deferredUntil: '2026-12-16T04:00:00.000Z',
        },
      },
    ];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      'skipped: deferred until 2026-12-16T04:00:00.000Z — the code graph builds the newest commit when the gap ends',
    );
    expect(dockerCalls()).toEqual([]);
    expect(steps()).toEqual([]);
    expect(seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('an unknown state builds and uploads, naming the state', async () => {
    needed = [{ status: 200, body: { state: 'someday', reason: null } }];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "answered the state 'someday', which this script does not know — building",
    );
    expect(steps()).toEqual(['npm-install', 'emit']);
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(1);
  });

  it('an answer with no state builds', async () => {
    needed = [{ status: 200, body: {} }];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain('answered no state — building');
    expect(steps()).toEqual(['npm-install', 'emit']);
  });
});
