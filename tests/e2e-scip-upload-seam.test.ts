import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockAgent, fetch as undiciFetch } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answerScipCredentialRoute,
  answerScipUploadRoute,
  scipUploadMockIndexer,
  emptyScipUploadMockState,
  installScipUploadMock,
  liveScipUploadCredentials,
  readScipUploadMockState,
  scipUploadMockEnabled,
  updateScipUploadMockState,
  writeScipUploadMockState,
} from '@/lib/test-scip-upload-mock';

// The acceptance lane's SCIP upload-credential seam (MOTIR-12345): one state file
// answered as motir-ai's three routes and as the code graph's upload routes. These
// pin the answers the acceptance recording rests on — the same bodies and problem
// documents the story's integration gate replay serves.

const REPO = 'acme-labs/billing';
const AI = 'http://motir-ai.e2e.local';
const CREDENTIALS = '/v1/code-graph/upload-credentials';
const BEARER = 'Bearer e2e-acceptance-placeholder-token';

let dir: string;

const mint = (repoRef = REPO, name = 'ci') =>
  answerScipCredentialRoute('POST', CREDENTIALS, BEARER, JSON.stringify({ repoRef, name }));
const register = (repoRef = REPO) =>
  updateScipUploadMockState((s) => {
    s.registered.push(repoRef);
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scip-seam-'));
  vi.stubEnv('MOTIR_SCIP_UPLOAD_STATE_PATH', join(dir, 'state.json'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('the state file', () => {
  it('reads empty before anything is written, and round-trips what is', () => {
    expect(readScipUploadMockState()).toEqual(emptyScipUploadMockState());
    writeScipUploadMockState(emptyScipUploadMockState('http://127.0.0.1:9'));
    expect(readScipUploadMockState().uploadUrl).toBe('http://127.0.0.1:9');
  });

  it('refuses to guess a path when none is set', () => {
    vi.stubEnv('MOTIR_SCIP_UPLOAD_STATE_PATH', '');
    expect(() => readScipUploadMockState()).toThrow(/MOTIR_SCIP_UPLOAD_STATE_PATH/);
  });
});

describe('motir-ai’s upload-credential routes', () => {
  beforeEach(() => writeScipUploadMockState(emptyScipUploadMockState('http://127.0.0.1:9')));

  it('refuses an unregistered repository and a missing bearer', () => {
    expect(mint()).toEqual({
      status: 409,
      body: {
        type: 'https://motir.co/errors/codegraph_repository_not_registered',
        title: 'codegraph_repository_not_registered',
        status: 409,
        code: 'codegraph_repository_not_registered',
      },
    });
    register();
    expect(answerScipCredentialRoute('POST', CREDENTIALS, undefined, '').status).toBe(401);
  });

  it('mints with the token once, lists without it, and revokes once', () => {
    register();
    const minted = mint();
    expect(minted.status).toBe(201);
    const body = minted.body as Record<string, string>;
    expect(body).toMatchObject({
      name: 'ci',
      repositoryId: '7f3c2a10-0000-4000-8000-000000000001',
      uploadUrl: 'http://127.0.0.1:9',
    });
    expect(body['token']).toMatch(/^cgk_e2e_01_q{28}$/);
    expect(body['displayPrefix']).toBe(body['token']!.slice(0, 12));

    const listed = answerScipCredentialRoute(
      'GET',
      `${CREDENTIALS}?coreOrganizationId=o&repoRef=${encodeURIComponent(REPO)}`,
      BEARER,
      '',
    );
    expect(listed.status).toBe(200);
    const list = listed.body as { repositoryId: string; credentials: Array<object> };
    expect(list.repositoryId).toBe(body['repositoryId']);
    expect(list.credentials).toEqual([
      {
        credentialId: body['credentialId'],
        name: 'ci',
        displayPrefix: body['displayPrefix'],
        createdAt: expect.any(String),
        revokedAt: null,
      },
    ]);
    expect(JSON.stringify(list)).not.toContain(body['token']);

    const revoke = () =>
      answerScipCredentialRoute(
        'POST',
        `${CREDENTIALS}/${body['credentialId']}/revoke`,
        BEARER,
        JSON.stringify({ repoRef: REPO }),
      );
    expect(revoke()).toEqual({
      status: 200,
      body: { credentialId: body['credentialId'], revoked: true },
    });
    expect(revoke().body).toEqual({ credentialId: body['credentialId'], revoked: false });
    expect(liveScipUploadCredentials(readScipUploadMockState(), REPO)).toEqual([]);
  });

  it('refuses a sixth live credential', () => {
    register();
    for (let i = 0; i < 5; i += 1) expect(mint().status).toBe(201);
    expect(mint()).toMatchObject({
      status: 409,
      body: { code: 'upload_credential_limit_reached' },
    });
  });

  it('answers a queued failure once, then answers normally; an unknown route is 404', () => {
    register();
    updateScipUploadMockState((s) => {
      s.failNext.push({ match: `POST ${CREDENTIALS}`, code: 'codegraph_unavailable', status: 503 });
    });
    expect(mint()).toMatchObject({ status: 503, body: { code: 'codegraph_unavailable' } });
    expect(mint().status).toBe(201);
    expect(
      answerScipCredentialRoute('DELETE', CREDENTIALS, BEARER, JSON.stringify({ repoRef: REPO })),
    ).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(readScipUploadMockState().journal.map((j) => j.method)).toEqual([
      'POST',
      'POST',
      'DELETE',
    ]);
  });
});

describe('the code graph’s upload routes', () => {
  beforeEach(() => {
    writeScipUploadMockState(emptyScipUploadMockState());
    register();
    register('acme-labs/docs');
  });

  it('is not an upload route ⇒ null', () => {
    expect(answerScipUploadRoute('GET', '/healthz', undefined)).toBeNull();
  });

  it('accepts a live token for its own repository and reports the upload ingested', () => {
    const { token, repositoryId } = mint().body as Record<string, string>;
    const accepted = answerScipUploadRoute(
      'POST',
      `/v1/repositories/${repositoryId}/scip-uploads?commit=abc&indexer=scip-go&root=.`,
      `Bearer ${token}`,
    );
    expect(accepted).toEqual({
      status: 202,
      body: { uploadId: '9b1d0c22-0000-4000-8000-000000000001', state: 'accepted' },
    });
    const { uploadId } = accepted!.body as { uploadId: string };
    expect(
      answerScipUploadRoute(
        'GET',
        `/v1/repositories/${repositoryId}/scip-uploads/${uploadId}`,
        `Bearer ${token}`,
      ),
    ).toEqual({
      status: 200,
      body: { uploadId, repositoryId, commit: 'abc', state: 'ingested', reason: null },
    });
    expect(
      answerScipUploadRoute(
        'GET',
        `/v1/repositories/${repositoryId}/scip-uploads/nope`,
        `Bearer ${token}`,
      ),
    ).toMatchObject({ status: 404 });
  });

  it('answers the indexer read for a live token with the image and steps the shell form runs (MOTIR-12850)', () => {
    const { token, repositoryId } = mint().body as Record<string, string>;
    const path = `/v1/repositories/${repositoryId}/scip-uploads/indexers/scip-go`;
    expect(answerScipUploadRoute('GET', path, `Bearer ${token}`)).toEqual({
      status: 200,
      body: scipUploadMockIndexer(repositoryId!, 'scip-go'),
    });
    expect(scipUploadMockIndexer(repositoryId!, 'scip-go')).toMatchObject({
      indexer: 'scip-go',
      image: expect.stringMatching(/@sha256:[0-9a-f]{64}$/),
      recipes: [{ id: 'npm-install', needs: [], command: 'true' }],
      emitCommand: expect.stringContaining('> index.scip'),
    });
    expect(answerScipUploadRoute('POST', path, `Bearer ${token}`)).toMatchObject({ status: 404 });
    expect(answerScipUploadRoute('GET', path, 'Bearer cgk_nobody')).toMatchObject({ status: 401 });
  });

  it('refuses 401 a revoked token, an unknown one, and one from another repository', () => {
    const own = mint().body as Record<string, string>;
    const other = mint('acme-labs/docs').body as Record<string, string>;
    const refused = {
      status: 401,
      body: { error: { code: 'unauthenticated', message: 'the credential is not valid' } },
    };
    const path = `/v1/repositories/${own['repositoryId']}/scip-uploads`;
    expect(answerScipUploadRoute('POST', path, `Bearer ${other['token']}`)).toEqual(refused);
    expect(answerScipUploadRoute('POST', path, 'Bearer cgk_nobody')).toEqual(refused);
    expect(answerScipUploadRoute('POST', path, undefined)).toEqual(refused);
    answerScipCredentialRoute(
      'POST',
      `${CREDENTIALS}/${own['credentialId']}/revoke`,
      BEARER,
      JSON.stringify({ repoRef: REPO }),
    );
    expect(answerScipUploadRoute('POST', path, `Bearer ${own['token']}`)).toEqual(refused);
  });
});

describe('the webServer seam', () => {
  it('is gated on its flag, the production harness and the state path', () => {
    expect(scipUploadMockEnabled()).toBe(false);
    vi.stubEnv('E2E_TEST_SCIP_UPLOAD', '1');
    expect(scipUploadMockEnabled()).toBe(false);
    vi.stubEnv('E2E_PROD_HARNESS', '1');
    expect(scipUploadMockEnabled()).toBe(true);
    vi.stubEnv('MOTIR_SCIP_UPLOAD_STATE_PATH', '');
    expect(scipUploadMockEnabled()).toBe(false);
  });

  it('installs nothing when it is off', () => {
    const agent = new MockAgent();
    const get = vi.spyOn(agent, 'get');
    installScipUploadMock(agent);
    expect(get).not.toHaveBeenCalled();
  });

  it('answers motir-ai’s routes on the MOTIR_AI_URL origin from the state file', async () => {
    vi.stubEnv('E2E_TEST_SCIP_UPLOAD', '1');
    vi.stubEnv('E2E_PROD_HARNESS', '1');
    vi.stubEnv('MOTIR_AI_URL', `${AI}/`);
    writeScipUploadMockState(emptyScipUploadMockState('http://127.0.0.1:9'));
    register();
    const agent = new MockAgent();
    agent.disableNetConnect();
    installScipUploadMock(agent);

    const minted = await undiciFetch(`${AI}${CREDENTIALS}`, {
      method: 'POST',
      headers: { authorization: BEARER, 'content-type': 'application/json' },
      body: JSON.stringify({ coreOrganizationId: 'o', repoRef: REPO, name: 'ci' }),
      dispatcher: agent,
    });
    expect(minted.status).toBe(201);
    expect(minted.headers.get('content-type')).toBe('application/json');
    expect(await minted.json()).toMatchObject({ name: 'ci', uploadUrl: 'http://127.0.0.1:9' });

    const listed = await undiciFetch(
      `${AI}${CREDENTIALS}?coreOrganizationId=o&repoRef=${encodeURIComponent(REPO)}`,
      { headers: [['Authorization', BEARER]], dispatcher: agent },
    );
    expect(((await listed.json()) as { credentials: unknown[] }).credentials).toHaveLength(1);

    const revoked = await undiciFetch(`${AI}${CREDENTIALS}/nope/revoke`, {
      method: 'POST',
      headers: { authorization: BEARER },
      body: new TextEncoder().encode(JSON.stringify({ repoRef: REPO })),
      dispatcher: agent,
    });
    expect(await revoked.json()).toEqual({ credentialId: 'nope', revoked: false });

    const unauthenticated = await undiciFetch(`${AI}${CREDENTIALS}?repoRef=x`, {
      dispatcher: agent,
    });
    expect(unauthenticated.status).toBe(401);

    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as {
      journal: unknown[];
    };
    expect(state.journal).toHaveLength(4);
    await agent.close();
  });

  it('installs nothing without a motir-ai origin', () => {
    vi.stubEnv('E2E_TEST_SCIP_UPLOAD', '1');
    vi.stubEnv('E2E_PROD_HARNESS', '1');
    vi.stubEnv('MOTIR_AI_URL', '');
    const agent = new MockAgent();
    const get = vi.spyOn(agent, 'get');
    installScipUploadMock(agent);
    expect(get).not.toHaveBeenCalled();
  });
});
