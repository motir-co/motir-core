import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MotirAiBadRequestError,
  MotirAiCodeGraphRefusedError,
  MotirAiCodeGraphUnavailableError,
  MotirAiUnavailableError,
} from '@/lib/ai/errors';
import {
  preciseSkipOf,
  readCodeGraphIndexStatus,
  readCodeGraphSkippedFolders,
  saveCodeGraphSkippedFolders,
} from '@/lib/ai/motirAiClient';

// The skipped-folders routes and the status read's `preciseSkip` member (MOTIR-13140),
// against motir-ai's contract (MOTIR-13185 · MOTIR-13186, `docs/contract.md`).

const COMMIT = 'c'.repeat(40);
const INPUT = { coreOrganizationId: 'org_1', repoRef: 'moooon/web' };

const ANSWER = {
  folders: ['fixtures', 'e2e-app'],
  defaultFolders: ['fixtures', 'examples'],
  changed: true,
  latestCommit: {
    commitSha: COMMIT,
    skipped: [{ indexer: 'scip-typescript', root: 'examples/app', folder: 'examples' }],
    projects: [{ indexer: 'scip-typescript', projectRoot: 'packages/web' }],
  },
};

const PRECISE_SKIP = {
  folders: { defaults: ['fixtures', 'examples'], stopped: ['examples'], added: ['e2e-app'] },
  latestCommit: {
    sha: COMMIT,
    skipped: [{ root: 'fixtures/a', folder: 'fixtures' }],
    read: [{ root: 'packages/web', indexer: 'scip-typescript' }],
  },
  failedRun: null,
  covered: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });
}

function stubFetch(response: () => Response) {
  const fetchMock = vi.fn(async () => response());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const problem = (code: string, status: number, detail = 'refused') =>
  jsonResponse({ code, status, title: 'refused', detail }, status);

beforeEach(() => {
  vi.stubEnv('MOTIR_AI_URL', 'https://ai.example.test');
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('preciseSkipOf', () => {
  it.each([[undefined], [null]])('reads %j as no member', (value) => {
    expect(preciseSkipOf(value)).toBeNull();
  });

  it('reads the contracted shape as itself', () => {
    expect(preciseSkipOf(PRECISE_SKIP)).toEqual(PRECISE_SKIP);
    expect(preciseSkipOf({ ...PRECISE_SKIP, latestCommit: null, covered: null })).toMatchObject({
      latestCommit: null,
      covered: null,
    });
  });

  it('reads a failed run when the service sends one', () => {
    const failedRun = {
      root: 'examples/app',
      indexer: 'scip-typescript',
      reason: 'timeout',
      message: 'ran out of time',
      failedAt: '2026-12-22T10:00:00.000Z',
    };
    expect(preciseSkipOf({ ...PRECISE_SKIP, failedRun })?.failedRun).toEqual(failedRun);
  });

  it.each([
    ['a non-object', 'x'],
    ['no folders', { ...PRECISE_SKIP, folders: null }],
    [
      'a folder list that is not strings',
      { ...PRECISE_SKIP, folders: { defaults: [1], stopped: [], added: [] } },
    ],
    ['a non-boolean covered', { ...PRECISE_SKIP, covered: 'yes' }],
    ['a latest commit without a sha', { ...PRECISE_SKIP, latestCommit: { skipped: [], read: [] } }],
    [
      'a latest commit with a malformed root',
      { ...PRECISE_SKIP, latestCommit: { sha: COMMIT, skipped: [{ root: 1 }], read: [] } },
    ],
    [
      'a latest commit whose roots are not a list',
      { ...PRECISE_SKIP, latestCommit: { sha: COMMIT, skipped: 'x', read: [] } },
    ],
    ['a latest commit that is not an object', { ...PRECISE_SKIP, latestCommit: 'x' }],
    ['a failed run missing its fields', { ...PRECISE_SKIP, failedRun: { root: 'a' } }],
  ])('refuses %s as malformed', (_label, value) => {
    expect(() => preciseSkipOf(value)).toThrow(MotirAiUnavailableError);
  });
});

describe('the status read carries preciseSkip', () => {
  const STATUS = { state: 'indexed', indexedCommit: null, inProgressJob: null, lastFailure: null };

  it('passes the member through, and reads an absent one as null', async () => {
    stubFetch(() => jsonResponse({ ...STATUS, preciseSkip: PRECISE_SKIP }));
    await expect(readCodeGraphIndexStatus(INPUT)).resolves.toMatchObject({
      preciseSkip: PRECISE_SKIP,
    });
    stubFetch(() => jsonResponse(STATUS));
    await expect(readCodeGraphIndexStatus(INPUT)).resolves.toMatchObject({ preciseSkip: null });
  });
});

describe('readCodeGraphSkippedFolders', () => {
  it('reads the repository’s list with its two ids on the query', async () => {
    const fetchMock = stubFetch(() => jsonResponse(ANSWER));
    await expect(readCodeGraphSkippedFolders({ ...INPUT, timeoutMs: 1000 })).resolves.toEqual(
      ANSWER,
    );
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      'https://ai.example.test/v1/code-graph/skipped-folders?coreOrganizationId=org_1&repoRef=moooon%2Fweb',
    );
    expect(init.method).toBe('GET');
  });

  it('reads no latest commit as null', async () => {
    stubFetch(() => jsonResponse({ ...ANSWER, latestCommit: null }));
    await expect(readCodeGraphSkippedFolders(INPUT)).resolves.toMatchObject({
      latestCommit: null,
    });
  });

  it.each([
    ['not an object', 'x'],
    ['folders that are not strings', { ...ANSWER, folders: [1] }],
    ['default folders that are not strings', { ...ANSWER, defaultFolders: 'x' }],
    ['a non-boolean changed', { ...ANSWER, changed: 'yes' }],
    ['a latest commit that is not an object', { ...ANSWER, latestCommit: 'x' }],
    ['a latest commit without a sha', { ...ANSWER, latestCommit: { skipped: [], projects: [] } }],
    [
      'malformed skips',
      { ...ANSWER, latestCommit: { commitSha: COMMIT, skipped: [{}], projects: [] } },
    ],
  ])('refuses an answer with %s as malformed', async (_label, body) => {
    stubFetch(() => jsonResponse(body));
    await expect(readCodeGraphSkippedFolders(INPUT)).rejects.toBeInstanceOf(
      MotirAiUnavailableError,
    );
  });

  it('maps a 409 not-registered refusal and a 503 as the errors the service reads', async () => {
    stubFetch(() => problem('codegraph_repository_not_registered', 409));
    await expect(readCodeGraphSkippedFolders(INPUT)).rejects.toBeInstanceOf(
      MotirAiCodeGraphRefusedError,
    );
    stubFetch(() => problem('codegraph_unavailable', 503));
    await expect(readCodeGraphSkippedFolders(INPUT)).rejects.toBeInstanceOf(
      MotirAiCodeGraphUnavailableError,
    );
  });
});

describe('saveCodeGraphSkippedFolders', () => {
  it('PUTs the whole list for the one repository and reads the saved answer', async () => {
    const { latestCommit: _omitted, ...saved } = ANSWER;
    const fetchMock = stubFetch(() => jsonResponse(saved));
    await expect(
      saveCodeGraphSkippedFolders({ ...INPUT, folders: ['fixtures', 'e2e-app'] }),
    ).resolves.toEqual({ ...saved, latestCommit: null });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ai.example.test/v1/code-graph/skipped-folders');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({
      coreOrganizationId: 'org_1',
      repoRef: 'moooon/web',
      folders: ['fixtures', 'e2e-app'],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('carries the code graph’s own message when it refuses a name', async () => {
    stubFetch(() => problem('validation_error', 400, 'folder name "a/b" is not a single segment'));
    const error = await saveCodeGraphSkippedFolders({ ...INPUT, folders: ['a/b'] }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MotirAiBadRequestError);
    expect(error).toMatchObject({
      httpStatus: 400,
      detail: 'folder name "a/b" is not a single segment',
    });
  });

  it('is malformed on an answer without the list', async () => {
    stubFetch(() => jsonResponse({}));
    await expect(saveCodeGraphSkippedFolders({ ...INPUT, folders: [] })).rejects.toBeInstanceOf(
      MotirAiUnavailableError,
    );
  });
});
