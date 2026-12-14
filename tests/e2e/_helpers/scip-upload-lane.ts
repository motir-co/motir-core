import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import {
  scipUploadManagedCredentialService,
  type ScipUploadManagedPassOutcome,
  type ScipUploadManagedSummary,
} from '@/lib/services/scipUploadManagedCredentialService';
import {
  CODEGRAPH_REPOSITORY_ID_VARIABLE,
  CODEGRAPH_UPLOAD_URL_VARIABLE,
  SCIP_UPLOAD_TOKEN_SECRET,
} from '@/lib/codeGraph/scipUploadActionsNames';
import {
  answerScipCredentialRoute,
  answerScipUploadRoute,
  emptyScipUploadMockState,
  readScipUploadMockState,
  updateScipUploadMockState,
  writeScipUploadMockState,
  type ScipUploadMockState,
} from '@/lib/test-scip-upload-mock';
import {
  createRepositoryActionsConfigFake,
  type RepositoryActionsConfigFake,
} from '../../helpers/repositoryActionsConfigFake';
import { writeFakeDocker } from '../../helpers/scipUploadFakeDocker';
import {
  E2E_GITHUB_TOKEN_ENCRYPTION_KEY,
  E2E_PROVISIONING_ORG,
  E2E_STUDIO_APP_ID,
} from './github-const';

// THE SPEC RUNNER'S HALF OF THE SCIP UPLOAD-CREDENTIAL LANE (Story MOTIR-12262 ·
// MOTIR-12345). Three pieces, all in the runner process:
//
//   1. THE MAINTENANCE TICK. `system.scip-upload-credential-maintenance` is a cron
//      job; the spec holds its schedule so the worker never runs it, and — as
//      `reconcile-tick.ts` drives the reconcile — calls the SHIPPED
//      `scipUploadManagedCredentialService.sweep()` here. Everything from the
//      service down is real. Its two boundaries are faked in this process's `fetch`:
//      motir-ai on the `MOTIR_AI_URL` origin answers from the lane's shared state
//      file (`lib/test-scip-upload-mock.ts`, the same answers the webServer's seam
//      gives a person), and GitHub's repository Actions is the shared libsodium fake
//      (`tests/helpers/repositoryActionsConfigFake.ts`), so every sealed secret the
//      tick writes is opened and read back.
//   2. THE CODE GRAPH STAND-IN: a loopback HTTP server answering the indexer read,
//      upload and upload-state routes from the same state file. Its origin is the `uploadUrl`
//      a mint answers, so what a person copies points at it.
//   3. THE SHELL FORM, run as a child process (`scripts/scip-upload/scip-upload.sh`,
//      the script the reusable workflow runs) — never `execFileSync`, which would
//      stall the stand-in it talks to on this same event loop.

const SCRIPT = join(process.cwd(), 'scripts/scip-upload/scip-upload.sh');
/** The commit the shell form uploads for. */
export const SCIP_COMMIT = 'a1b2c3d4'.repeat(5);

export interface GithubCall {
  method: string;
  url: string;
  rawBody: string | null;
}

export interface ScipUploadLane {
  /** The stand-in's origin: the `uploadUrl` every mint answers. */
  readonly uploadUrl: string;
  readonly repoActions: RepositoryActionsConfigFake;
  /** Every GitHub call the tick made, in order. */
  readonly github: GithubCall[];
  /** GitHub calls no fake answered — always expected empty. */
  readonly unexpected: GithubCall[];
  /** One maintenance pass over every row, as the hourly job runs it. */
  sweep(): Promise<ScipUploadManagedSummary>;
  /** The same pass over one row, with its outcome. */
  maintainRow(rowId: string): Promise<ScipUploadManagedPassOutcome>;
  /** What the tick left in a repository's Actions. */
  installed(repoRef: string): { token?: string; repositoryId?: string; uploadUrl?: string };
  register(repoRef: string): void;
  state(): ScipUploadMockState;
  /** Answer the next motir-ai call matching `METHOD path-suffix` with this problem. */
  failNext(match: string, code: string, status: number): void;
  /** Seed live credentials on a repository directly in the code graph's store. */
  seedLive(repoRef: string, count: number): void;
  close(): Promise<void>;
}

export interface ShellRun {
  code: number;
  out: string;
  /** The script's last line: its verdict. */
  last: string;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Start the stand-in, reset the shared state, and fake the tick's boundaries. */
export async function startScipUploadLane(): Promise<ScipUploadLane> {
  const statePath = process.env['MOTIR_SCIP_UPLOAD_STATE_PATH'];
  if (!statePath) throw new Error('the acceptance lane sets MOTIR_SCIP_UPLOAD_STATE_PATH');
  mkdirSync(dirname(statePath), { recursive: true });

  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const answer = answerScipUploadRoute(
        req.method ?? 'GET',
        req.url ?? '/',
        req.headers['authorization'],
      ) ?? { status: 404, body: { error: { code: 'not_found', message: 'no such route' } } };
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const uploadUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeScipUploadMockState(emptyScipUploadMockState(uploadUrl));

  // The provisioning App the tick mints its installation token with — the job
  // worker's own credentials (`githubMergeSeamEnv`).
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const saved = new Map<string, string | undefined>();
  const env: Record<string, string> = {
    GITHUB_FALLBACK_ORG: E2E_PROVISIONING_ORG,
    GITHUB_STUDIO_APP_ID: E2E_STUDIO_APP_ID,
    GITHUB_STUDIO_APP_PRIVATE_KEY: privateKey,
    GITHUB_TOKEN_ENCRYPTION_KEY: E2E_GITHUB_TOKEN_ENCRYPTION_KEY,
  };
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  _resetInstallationTokenCache();

  const aiOrigin = (process.env['MOTIR_AI_URL'] ?? '').replace(/\/+$/, '');
  if (!aiOrigin) throw new Error('the acceptance lane sets MOTIR_AI_URL on the runner');
  const repoActions = createRepositoryActionsConfigFake();
  const github: GithubCall[] = [];
  const unexpected: GithubCall[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const rawBody = typeof init?.body === 'string' ? init.body : null;
    if (url.startsWith(`${aiOrigin}/`)) {
      const headers = new Headers(init?.headers);
      const answer = answerScipCredentialRoute(
        method,
        url.slice(aiOrigin.length),
        headers.get('authorization') ?? undefined,
        rawBody ?? '',
      );
      return json(answer.status, answer.body);
    }
    if (!url.startsWith('https://api.github.com/')) return realFetch(input, init);
    const call = { method, url, rawBody };
    github.push(call);
    if (/\/app\/installations\/[^/]+\/access_tokens$/.test(url) && method === 'POST') {
      return json(201, {
        token: 'ghs_e2e_scip_upload',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const answered = await repoActions.handle(url, method, rawBody);
    if (answered) return answered;
    unexpected.push(call);
    return json(500, { message: `the SCIP upload lane does not answer ${method} ${url}` });
  };

  return {
    uploadUrl,
    repoActions,
    github,
    unexpected,
    sweep: () => scipUploadManagedCredentialService.sweep(),
    maintainRow: (rowId) => scipUploadManagedCredentialService.maintainRow(rowId),
    installed(repoRef) {
      const variables = repoActions.variables(repoRef);
      return {
        token: repoActions.secrets(repoRef).get(SCIP_UPLOAD_TOKEN_SECRET),
        repositoryId: variables.get(CODEGRAPH_REPOSITORY_ID_VARIABLE),
        uploadUrl: variables.get(CODEGRAPH_UPLOAD_URL_VARIABLE),
      };
    },
    register(repoRef) {
      updateScipUploadMockState((state) => {
        if (!state.registered.includes(repoRef)) state.registered.push(repoRef);
      });
    },
    state: readScipUploadMockState,
    failNext(match, code, status) {
      updateScipUploadMockState((state) => {
        state.failNext.push({ match, code, status });
      });
    },
    seedLive(repoRef, count) {
      for (let i = 0; i < count; i += 1) {
        const answer = answerScipCredentialRoute(
          'POST',
          '/v1/code-graph/upload-credentials',
          'Bearer seed',
          JSON.stringify({ repoRef, name: `seeded-${i + 1}` }),
        );
        if (answer.status !== 201) throw new Error(`seed refused: ${JSON.stringify(answer)}`);
      }
    },
    async close() {
      globalThis.fetch = realFetch;
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      _resetInstallationTokenCache();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

/** Run the shipped shell form with the documented settings, as a CI job sets them. */
export async function runShellUpload(settings: {
  token?: string;
  repositoryId?: string;
  uploadUrl?: string;
}): Promise<ShellRun> {
  const dir = mkdtempSync(join(tmpdir(), 'scip-acceptance-'));
  // The index is the code graph's own (MOTIR-12850): the stand-in's indexer read names
  // an emit that writes a fixture `index.scip`, run through a stand-in docker.
  const bin = mkdtempSync(join(tmpdir(), 'scip-acceptance-bin-'));
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PATH: process.env['PATH'] ?? '',
    HOME: dir,
    MOTIR_SCIP_UPLOAD_TOKEN: settings.token ?? '',
    MOTIR_CODEGRAPH_REPOSITORY_ID: settings.repositoryId ?? '',
    MOTIR_CODEGRAPH_UPLOAD_URL: settings.uploadUrl ?? '',
    MOTIR_SCIP_COMMIT: SCIP_COMMIT,
    MOTIR_SCIP_BRANCH: 'main',
    MOTIR_SCIP_DEFAULT_BRANCH: 'main',
    MOTIR_SCIP_EVENT: 'push',
    MOTIR_SCIP_INDEXER: 'scip-typescript',
    MOTIR_SCIP_ROOT: dir,
    MOTIR_SCIP_WORKSPACE: dir,
    MOTIR_SCIP_DOCKER: writeFakeDocker(bin),
    MOTIR_SCIP_RETRY_SECONDS: '0',
  };
  try {
    return await new Promise<ShellRun>((resolve, reject) => {
      const child = spawn('bash', [SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', reject);
      child.on('close', (code) =>
        resolve({ code: code ?? -1, out, last: out.trim().split('\n').at(-1) ?? '' }),
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
}

/** The script's verdict on a token the code graph does not hold live. */
export const SHELL_REFUSED_401 =
  'refused: the indexer read answered HTTP 401 unauthenticated: the credential is not valid';
