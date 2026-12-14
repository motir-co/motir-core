import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { scipUploadMockIndexer } from '@/lib/test-scip-upload-mock';

// THE CODE-GRAPH SEAM for Story MOTIR-12262's integration gate (MOTIR-12344). motir-core's
// CI can start neither a running motir-ai nor a running motir-codegraph (codegraph's image
// is in a private registry, and motir-ai's real-codegraph harness checks codegraph out
// with an App token core does not hold), so this is ONE real HTTP server on loopback that
// plays both sides of the credential's life:
//
//   - a REPLAY of motir-ai's three upload-credential routes, which core's motir-ai client
//     is pointed at through `MOTIR_AI_URL` — the same paths, bodies, problem documents and
//     validation the client reads;
//   - a STAND-IN for the code graph's indexer read, upload and upload-state routes,
//     which the shipped shell form (`scripts/scip-upload/scip-upload.sh`) reaches as a
//     child process; the indexer read answers the acceptance lane's description
//     (`scipUploadMockIndexer`), run through a stand-in docker.
//
// The two share ONE store of credentials, so the stand-in accepts an upload only with a
// token the replay issued and has not revoked: a token Motir never installed, or one a
// rotation or a person revoked, is refused 401 exactly as the code graph refuses it.

export interface ReplayCredential {
  credentialId: string;
  repoRef: string;
  name: string;
  displayPrefix: string;
  createdAt: string;
  revokedAt: string | null;
  token: string;
}

export interface ReplayCall {
  method: string;
  path: string;
  /** The `Authorization` header, for the stand-in's calls only. */
  authorization?: string;
}

export interface CodeGraphReplay {
  /** The server's origin: both `MOTIR_AI_URL` and the upload URL the replay answers. */
  readonly url: string;
  readonly calls: ReplayCall[];
  /** Every credential ever issued, in issue order. */
  readonly credentials: ReplayCredential[];
  /** Repositories (`owner/name`) the code graph has registered. */
  readonly registered: Set<string>;
  /** The code graph's repository id for `repoRef` (stable per repository). */
  repositoryIdOf(repoRef: string): string;
  live(repoRef: string): ReplayCredential[];
  /** The highest number of live credentials any one repository held at any replay call. */
  readonly maxLive: number;
  /** Answer the next replay call matching `METHOD suffix` with this problem instead. */
  failNext(match: string, code: string, status: number): void;
  /** Calls to the replay (motir-ai's routes) only. */
  aiCalls(): ReplayCall[];
  close(): Promise<void>;
}

const CREDENTIALS = '/v1/code-graph/upload-credentials';
const UPLOAD = /^\/v1\/repositories\/([^/]+)\/scip-uploads(?:\/([^/]+))?$/;
const INDEXER = /^\/v1\/repositories\/([^/]+)\/scip-uploads\/indexers\/([^/]+)$/;
const REVOKE = /^\/v1\/code-graph\/upload-credentials\/([^/]+)\/revoke$/;

/** A code-graph route the stand-in answers: an indexer read, the upload, or a state read. */
interface StandInRoute {
  repositoryId: string;
  uploadId?: string;
  indexer?: string;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
function problem(res: ServerResponse, code: string, status: number): void {
  send(res, status, { type: `https://motir.co/errors/${code}`, title: code, status, code });
}

export async function startCodeGraphReplay(): Promise<CodeGraphReplay> {
  const calls: ReplayCall[] = [];
  const credentials: ReplayCredential[] = [];
  const registered = new Set<string>();
  const repositoryIds = new Map<string, string>();
  const failures: Array<{ match: string; code: string; status: number }> = [];
  const uploads = new Map<string, { repositoryId: string; commit: string }>();
  let maxLive = 0;
  let url = '';

  const live = (repoRef: string) =>
    credentials.filter((c) => c.repoRef === repoRef && c.revokedAt === null);
  const repositoryIdOf = (repoRef: string) => {
    let id = repositoryIds.get(repoRef);
    if (!id) {
      const n = repositoryIds.size + 1;
      id = `7f3c2a10-0000-4000-8000-${String(n).padStart(12, '0')}`;
      repositoryIds.set(repoRef, id);
    }
    return id;
  };
  const sampleLive = () => {
    for (const repoRef of new Set(credentials.map((c) => c.repoRef))) {
      maxLive = Math.max(maxLive, live(repoRef).length);
    }
  };

  function replay(req: IncomingMessage, res: ServerResponse, path: URL, raw: string): void {
    const method = req.method ?? 'GET';
    sampleLive();
    const failure = failures.findIndex((f) => `${method} ${path.pathname}`.endsWith(f.match));
    if (failure >= 0) {
      const [f] = failures.splice(failure, 1);
      return problem(res, f!.code, f!.status);
    }
    if (req.headers['authorization'] !== 'Bearer svc-token') {
      return problem(res, 'unauthenticated', 401);
    }
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const repoRef = String(
      method === 'GET' ? (path.searchParams.get('repoRef') ?? '') : (body['repoRef'] ?? ''),
    );
    if (!registered.has(repoRef)) return problem(res, 'codegraph_repository_not_registered', 409);

    if (path.pathname === CREDENTIALS && method === 'POST') {
      if (live(repoRef).length >= 5) return problem(res, 'upload_credential_limit_reached', 409);
      const n = credentials.length + 1;
      const token = `cgk_gate_${String(n).padStart(2, '0')}_${'q'.repeat(28)}`;
      const credential: ReplayCredential = {
        credentialId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        repoRef,
        name: String(body['name']),
        displayPrefix: token.slice(0, 12),
        createdAt: new Date(Date.UTC(2026, 10, 28, 0, n)).toISOString(),
        revokedAt: null,
        token,
      };
      credentials.push(credential);
      sampleLive();
      return send(res, 201, {
        credentialId: credential.credentialId,
        name: credential.name,
        displayPrefix: credential.displayPrefix,
        token,
        repositoryId: repositoryIdOf(repoRef),
        uploadUrl: url,
      });
    }
    if (path.pathname === CREDENTIALS && method === 'GET') {
      return send(res, 200, {
        repositoryId: repositoryIdOf(repoRef),
        credentials: credentials
          .filter((c) => c.repoRef === repoRef)
          .map(({ credentialId, name, displayPrefix, createdAt, revokedAt }) => ({
            credentialId,
            name,
            displayPrefix,
            createdAt,
            revokedAt,
          })),
      });
    }
    const revoke = REVOKE.exec(path.pathname);
    if (revoke && method === 'POST') {
      const id = decodeURIComponent(revoke[1]!);
      const credential = credentials.find((c) => c.credentialId === id && c.repoRef === repoRef);
      const revoked = credential !== undefined && credential.revokedAt === null;
      if (credential && revoked) credential.revokedAt = new Date().toISOString();
      return send(res, 200, { credentialId: id, revoked });
    }
    return problem(res, 'not_found', 404);
  }

  /** The code graph: a token is good for its OWN repository while it is live. */
  function standIn(req: IncomingMessage, res: ServerResponse, route: StandInRoute, q: URL) {
    const method = req.method ?? 'GET';
    const { repositoryId } = route;
    const bearer = /^Bearer (.+)$/.exec(req.headers['authorization'] ?? '')?.[1];
    const credential = credentials.find((c) => c.token === bearer && c.revokedAt === null);
    if (!credential || repositoryIdOf(credential.repoRef) !== repositoryId) {
      return send(res, 401, {
        error: { code: 'unauthenticated', message: 'the credential is not valid' },
      });
    }
    if (route.indexer !== undefined) {
      return method === 'GET'
        ? send(res, 200, scipUploadMockIndexer(repositoryId, route.indexer))
        : send(res, 404, { error: { code: 'not_found', message: 'no such route' } });
    }
    if (method === 'POST' && route.uploadId === undefined) {
      const uploadId = `9b1d0c22-0000-4000-8000-${String(uploads.size + 1).padStart(12, '0')}`;
      uploads.set(uploadId, { repositoryId, commit: q.searchParams.get('commit') ?? '' });
      return send(res, 202, { uploadId, state: 'accepted' });
    }
    const upload = route.uploadId !== undefined ? uploads.get(route.uploadId) : undefined;
    if (method === 'GET' && upload && upload.repositoryId === repositoryId) {
      return send(res, 200, {
        uploadId: route.uploadId,
        repositoryId,
        commit: upload.commit,
        state: 'ingested',
        reason: null,
      });
    }
    return send(res, 404, { error: { code: 'not_found', message: 'no such upload' } });
  }

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://replay');
      const indexer = INDEXER.exec(path.pathname);
      const upload = UPLOAD.exec(path.pathname);
      const route: StandInRoute | null = indexer
        ? {
            repositoryId: decodeURIComponent(indexer[1]!),
            indexer: decodeURIComponent(indexer[2]!),
          }
        : upload
          ? {
              repositoryId: decodeURIComponent(upload[1]!),
              ...(upload[2] !== undefined && { uploadId: decodeURIComponent(upload[2]) }),
            }
          : null;
      calls.push({
        method: req.method ?? '',
        path: path.pathname,
        ...(route && { authorization: req.headers['authorization'] }),
      });
      if (route) return standIn(req, res, route, path);
      return replay(req, res, path, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    calls,
    credentials,
    registered,
    repositoryIdOf,
    live,
    get maxLive() {
      return maxLive;
    },
    failNext(match, code, status) {
      failures.push({ match, code, status });
    },
    aiCalls: () => calls.filter((c) => c.path.startsWith(CREDENTIALS)),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
