import { isE2EProdHarness } from '@/lib/e2eProdHarness';
import {
  fixtureFileExistsSync,
  readFixtureFileSync,
  replaceFixtureFileSync,
} from '@/lib/test-fixture-file';
import type { MockAgent } from 'undici';

// THE SCIP UPLOAD-CREDENTIAL SEAM for the acceptance lane (Story MOTIR-12262 ·
// MOTIR-12345). Node-only, E2E-only.
//
// The lane cannot start a running motir-ai or motir-codegraph, so this module is
// ONE fake of both sides of an upload credential's life, kept in ONE state file
// (`MOTIR_SCIP_UPLOAD_STATE_PATH`) that every process of the lane reads:
//
//   - motir-ai's three upload-credential routes (`POST`/`GET
//     /v1/code-graph/upload-credentials`, `POST …/:id/revoke`), answered on the
//     `MOTIR_AI_URL` origin — by the shared MockAgent in the webServer (a person
//     minting, listing and revoking an imported repository's credentials), and by
//     the spec runner's maintenance tick (`tests/e2e/_helpers/scip-upload-tick.ts`),
//     which calls the same {@link answerScipCredentialRoute};
//   - the code graph's upload and upload-state routes, answered by the runner's
//     loopback stand-in (`tests/e2e/_helpers/scip-upload-stand-in.ts`) through
//     {@link answerScipUploadRoute}, which the shipped shell form reaches as a child
//     process.
//
// Because the two halves share the file, the stand-in accepts an upload only with a
// token the fake motir-ai issued and has not revoked — a token a rotation retired or
// a person revoked is refused 401 exactly as the code graph refuses it. The answers
// match the motir-ai routes' bodies and problem documents byte for byte with the
// replay the story's integration gate runs on (`tests/helpers/scipUploadCodeGraphReplay.ts`).
//
// ⚠️ Fixture I/O goes through `lib/test-fixture-file.ts`, never `node:fs` here: this
// module is reachable from `instrumentation.ts`, and a dynamic `readFileSync` path
// traces the whole project into the standalone build (MOTIR-3219).

export interface ScipUploadMockCredential {
  credentialId: string;
  repoRef: string;
  name: string;
  displayPrefix: string;
  createdAt: string;
  revokedAt: string | null;
  token: string;
}

export interface ScipUploadMockState {
  /** The code graph stand-in's origin, which a mint answers as `uploadUrl`. */
  uploadUrl: string;
  /** Repositories (`owner/name`) the code graph has registered. */
  registered: string[];
  /** The code graph's repository id per `owner/name`. */
  repositoryIds: Record<string, string>;
  /** Every credential ever issued, in issue order. */
  credentials: ScipUploadMockCredential[];
  /** The next motir-ai call matching `METHOD path-suffix` answers this problem. */
  failNext: Array<{ match: string; code: string; status: number }>;
  /** Uploads the stand-in accepted, by id. */
  uploads: Record<string, { repositoryId: string; commit: string }>;
  /** Every call either half answered, in order. */
  journal: Array<{ method: string; path: string }>;
}

export interface ScipUploadMockAnswer {
  status: number;
  body: unknown;
}

/** Live credentials a repository may hold at once (motir-ai's limit). */
export const SCIP_UPLOAD_MOCK_LIVE_LIMIT = 5;

const CREDENTIALS = '/v1/code-graph/upload-credentials';
const REVOKE = /^\/v1\/code-graph\/upload-credentials\/([^/]+)\/revoke$/;
const UPLOAD = /^\/v1\/repositories\/([^/]+)\/scip-uploads(?:\/([^/]+))?$/;
const INDEXER = /^\/v1\/repositories\/([^/]+)\/scip-uploads\/indexers\/([^/]+)$/;

/** The image the stand-ins name for every indexer: a digest no registry serves. */
export const SCIP_UPLOAD_MOCK_IMAGE = `ghcr.io/motir-co/motir-codegraph-indexers@sha256:${'0'.repeat(64)}`;

/**
 * The code graph's indexer read (`GET …/scip-uploads/indexers/<indexer>`, MOTIR-12852)
 * as both stand-ins answer it: one install recipe every root can run and an emit that
 * writes a small protobuf-shaped `index.scip`. The shell form runs them through a
 * stand-in docker (`tests/helpers/scipUploadFakeDocker.ts`), never a real image.
 */
export function scipUploadMockIndexer(repositoryId: string, indexer: string): unknown {
  return {
    repositoryId,
    indexer,
    version: '0.0.0',
    imageRevision: 1,
    tag: `${indexer}-0.0.0-r1`,
    image: SCIP_UPLOAD_MOCK_IMAGE,
    recipes: [{ id: 'npm-install', needs: [], command: 'true' }],
    buildCommand: null,
    emitCommand: "printf '\\012\\005\\001\\002\\003' > index.scip",
  };
}

function statePath(): string {
  const path = process.env['MOTIR_SCIP_UPLOAD_STATE_PATH'];
  if (!path) throw new Error('MOTIR_SCIP_UPLOAD_STATE_PATH is not set');
  return path;
}

export function emptyScipUploadMockState(uploadUrl = ''): ScipUploadMockState {
  return {
    uploadUrl,
    registered: [],
    repositoryIds: {},
    credentials: [],
    failNext: [],
    uploads: {},
    journal: [],
  };
}

export function readScipUploadMockState(): ScipUploadMockState {
  const path = statePath();
  if (!fixtureFileExistsSync(path)) return emptyScipUploadMockState();
  return JSON.parse(readFixtureFileSync(path)) as ScipUploadMockState;
}

export function writeScipUploadMockState(state: ScipUploadMockState): void {
  replaceFixtureFileSync(statePath(), JSON.stringify(state));
}

/** Read, change and write the state as one step. */
export function updateScipUploadMockState<T>(edit: (state: ScipUploadMockState) => T): T {
  const state = readScipUploadMockState();
  const result = edit(state);
  writeScipUploadMockState(state);
  return result;
}

/** The code graph's repository id for `repoRef`, stable per repository. */
export function scipUploadMockRepositoryId(state: ScipUploadMockState, repoRef: string): string {
  let id = state.repositoryIds[repoRef];
  if (!id) {
    const n = Object.keys(state.repositoryIds).length + 1;
    id = `7f3c2a10-0000-4000-8000-${String(n).padStart(12, '0')}`;
    state.repositoryIds[repoRef] = id;
  }
  return id;
}

export function liveScipUploadCredentials(
  state: ScipUploadMockState,
  repoRef: string,
): ScipUploadMockCredential[] {
  return state.credentials.filter((c) => c.repoRef === repoRef && c.revokedAt === null);
}

function problem(code: string, status: number): ScipUploadMockAnswer {
  return { status, body: { type: `https://motir.co/errors/${code}`, title: code, status, code } };
}

/** Issue one credential in the state, as motir-ai's mint does. */
export function issueScipUploadMockCredential(
  state: ScipUploadMockState,
  repoRef: string,
  name: string,
): ScipUploadMockCredential {
  const n = state.credentials.length + 1;
  const token = `cgk_e2e_${String(n).padStart(2, '0')}_${'q'.repeat(28)}`;
  const credential: ScipUploadMockCredential = {
    credentialId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    repoRef,
    name,
    displayPrefix: token.slice(0, 12),
    createdAt: new Date().toISOString(),
    revokedAt: null,
    token,
  };
  state.credentials.push(credential);
  return credential;
}

/**
 * Answer one motir-ai upload-credential call. `path` carries its query string; the
 * service token is not checked beyond being a bearer, because the lane's placeholder
 * token is the only one any process holds.
 */
export function answerScipCredentialRoute(
  method: string,
  path: string,
  authorization: string | undefined,
  rawBody: string,
): ScipUploadMockAnswer {
  return updateScipUploadMockState((state) => {
    const url = new URL(path, 'http://motir-ai.local');
    state.journal.push({ method, path: url.pathname });
    const failure = state.failNext.findIndex((f) => `${method} ${url.pathname}`.endsWith(f.match));
    if (failure >= 0) {
      const [f] = state.failNext.splice(failure, 1);
      return problem(f!.code, f!.status);
    }
    if (!/^Bearer \S+$/.test(authorization ?? '')) return problem('unauthenticated', 401);
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    const repoRef = String(
      method === 'GET' ? (url.searchParams.get('repoRef') ?? '') : (body['repoRef'] ?? ''),
    );
    if (!state.registered.includes(repoRef)) {
      return problem('codegraph_repository_not_registered', 409);
    }

    if (url.pathname === CREDENTIALS && method === 'POST') {
      if (liveScipUploadCredentials(state, repoRef).length >= SCIP_UPLOAD_MOCK_LIVE_LIMIT) {
        return problem('upload_credential_limit_reached', 409);
      }
      const credential = issueScipUploadMockCredential(state, repoRef, String(body['name']));
      return {
        status: 201,
        body: {
          credentialId: credential.credentialId,
          name: credential.name,
          displayPrefix: credential.displayPrefix,
          token: credential.token,
          repositoryId: scipUploadMockRepositoryId(state, repoRef),
          uploadUrl: state.uploadUrl,
        },
      };
    }
    if (url.pathname === CREDENTIALS && method === 'GET') {
      return {
        status: 200,
        body: {
          repositoryId: scipUploadMockRepositoryId(state, repoRef),
          credentials: state.credentials
            .filter((c) => c.repoRef === repoRef)
            .map(({ credentialId, name, displayPrefix, createdAt, revokedAt }) => ({
              credentialId,
              name,
              displayPrefix,
              createdAt,
              revokedAt,
            })),
        },
      };
    }
    const revoke = REVOKE.exec(url.pathname);
    if (revoke && method === 'POST') {
      const id = decodeURIComponent(revoke[1]!);
      const credential = state.credentials.find(
        (c) => c.credentialId === id && c.repoRef === repoRef,
      );
      const revoked = credential !== undefined && credential.revokedAt === null;
      if (credential && revoked) credential.revokedAt = new Date().toISOString();
      return { status: 200, body: { credentialId: id, revoked } };
    }
    return problem('not_found', 404);
  });
}

/**
 * Answer one code-graph upload call, or null when `path` is not one. A token is good
 * for its OWN repository while it is live; anything else is the code graph's 401.
 */
export function answerScipUploadRoute(
  method: string,
  path: string,
  authorization: string | undefined,
): ScipUploadMockAnswer | null {
  const url = new URL(path, 'http://codegraph.local');
  const indexer = INDEXER.exec(url.pathname);
  const match = indexer ?? UPLOAD.exec(url.pathname);
  if (!match) return null;
  return updateScipUploadMockState((state) => {
    state.journal.push({ method, path: url.pathname });
    const repositoryId = decodeURIComponent(match[1]!);
    const bearer = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
    const credential = state.credentials.find((c) => c.token === bearer && c.revokedAt === null);
    if (!credential || scipUploadMockRepositoryId(state, credential.repoRef) !== repositoryId) {
      return {
        status: 401,
        body: { error: { code: 'unauthenticated', message: 'the credential is not valid' } },
      };
    }
    if (indexer) {
      return method === 'GET'
        ? {
            status: 200,
            body: scipUploadMockIndexer(repositoryId, decodeURIComponent(indexer[2]!)),
          }
        : { status: 404, body: { error: { code: 'not_found', message: 'no such route' } } };
    }
    if (method === 'POST' && !match[2]) {
      const n = Object.keys(state.uploads).length + 1;
      const uploadId = `9b1d0c22-0000-4000-8000-${String(n).padStart(12, '0')}`;
      state.uploads[uploadId] = { repositoryId, commit: url.searchParams.get('commit') ?? '' };
      return { status: 202, body: { uploadId, state: 'accepted' } };
    }
    const uploadId = match[2] ? decodeURIComponent(match[2]) : '';
    const upload = state.uploads[uploadId];
    if (method === 'GET' && upload && upload.repositoryId === repositoryId) {
      return {
        status: 200,
        body: { uploadId, repositoryId, commit: upload.commit, state: 'ingested', reason: null },
      };
    }
    return { status: 404, body: { error: { code: 'not_found', message: 'no such upload' } } };
  });
}

/** True when this process is allowed to install the seam at all. */
export function scipUploadMockEnabled(): boolean {
  return (
    process.env['E2E_TEST_SCIP_UPLOAD'] === '1' &&
    isE2EProdHarness() &&
    Boolean(process.env['MOTIR_SCIP_UPLOAD_STATE_PATH'])
  );
}

function bodyText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString('utf8');
  return '';
}

/** undici hands an intercept the request's headers as one plain object. */
function headerOf(headers: unknown, name: string): string | undefined {
  for (const [key, value] of Object.entries((headers ?? {}) as Record<string, unknown>)) {
    if (key.toLowerCase() === name) return String(value);
  }
  return undefined;
}

/** The webServer's half: motir-ai's three routes on the `MOTIR_AI_URL` origin. */
export function installScipUploadMock(agent: MockAgent): void {
  if (!scipUploadMockEnabled()) return;
  const aiOrigin = (process.env['MOTIR_AI_URL'] ?? '').replace(/\/+$/, '');
  if (!aiOrigin) return;
  agent
    .get(aiOrigin)
    .intercept({
      path: (p) => (p.split('?')[0] ?? '').startsWith(CREDENTIALS),
      method: (m) => m === 'GET' || m === 'POST',
    })
    .reply((opts) => {
      const answer = answerScipCredentialRoute(
        opts.method,
        String(opts.path),
        headerOf(opts.headers, 'authorization'),
        bodyText(opts.body),
      );
      return {
        statusCode: answer.status,
        data: JSON.stringify(answer.body),
        responseOptions: { headers: { 'content-type': 'application/json' } },
      };
    })
    .persist();
}
