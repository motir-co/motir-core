import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MotirAiBadRequestError, MotirAiUnavailableError } from '@/lib/ai/errors';
import { handOffCodeGraphIndex, readCodeGraphIndexStatus } from '@/lib/ai/motirAiClient';

// The INDEX HANDOFF and STATUS clients (MOTIR-11883 · story MOTIR-11022), against
// motir-ai's two routes (`docs/contract.md` in motir-ai). The source URL is a bearer
// secret: every refusal arm below also checks no error repeats it.

const SECRET = 'https://codeload.example.test/archive.tar.gz?token=bearer-secret-123';
const COMMIT = 'a'.repeat(40);

const COMMON = {
  coreOrganizationId: 'org_1',
  coreWorkspaceId: 'ws_1',
  coreProjectId: 'pj_1',
  repoRef: 'moooon/motir-core',
  commitSha: COMMIT,
  ref: 'main',
  sourceUrl: SECRET,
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

const sentBody = (fetchMock: ReturnType<typeof stubFetch>) =>
  JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));

beforeEach(() => {
  vi.stubEnv('MOTIR_AI_URL', 'https://ai.example.test');
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('handOffCodeGraphIndex', () => {
  it.each(['first_index', 'refresh'] as const)(
    'POSTs a %s with the service token and answers the job id',
    async (kind) => {
      const fetchMock = stubFetch(() => jsonResponse({ jobId: 'job_1' }, 202));

      await expect(handOffCodeGraphIndex({ ...COMMON, kind })).resolves.toEqual({
        outcome: 'accepted',
        jobId: 'job_1',
      });
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://ai.example.test/v1/code-graph/index-handoff');
      expect(init.method).toBe('POST');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer svc-token');
      expect(sentBody(fetchMock)).toEqual({ ...COMMON, kind });
    },
  );

  it('a push also carries the previous head and the changed paths', async () => {
    const fetchMock = stubFetch(() => jsonResponse({ jobId: 'job_2' }, 202));
    const previousCommitSha = 'b'.repeat(40);

    await handOffCodeGraphIndex({
      ...COMMON,
      kind: 'push',
      previousCommitSha,
      changedPaths: ['src/a.ts', 'src/b.ts'],
    });
    expect(sentBody(fetchMock)).toEqual({
      ...COMMON,
      kind: 'push',
      previousCommitSha,
      changedPaths: ['src/a.ts', 'src/b.ts'],
    });
  });

  it('a first index or refresh never sends the push-only fields', async () => {
    const fetchMock = stubFetch(() => jsonResponse({ jobId: 'job_3' }, 202));
    await handOffCodeGraphIndex({ ...COMMON, kind: 'refresh' });
    expect(sentBody(fetchMock)).not.toHaveProperty('previousCommitSha');
    expect(sentBody(fetchMock)).not.toHaveProperty('changedPaths');
  });

  it('a default-branch handoff leaves isDefaultBranch out of the body (MOTIR-12257)', async () => {
    const fetchMock = stubFetch(() => jsonResponse({ jobId: 'job_4' }, 202));
    await handOffCodeGraphIndex({ ...COMMON, kind: 'refresh' });
    expect(sentBody(fetchMock)).not.toHaveProperty('isDefaultBranch');
  });

  it.each([false, true])('an explicit isDefaultBranch %s is sent as given', async (value) => {
    const fetchMock = stubFetch(() => jsonResponse({ jobId: 'job_5' }, 202));
    const previousCommitSha = 'b'.repeat(40);
    await handOffCodeGraphIndex({
      ...COMMON,
      ref: 'feature-x',
      kind: 'push',
      previousCommitSha,
      changedPaths: ['src/a.ts'],
      isDefaultBranch: value,
    });
    expect(sentBody(fetchMock)).toEqual({
      ...COMMON,
      ref: 'feature-x',
      kind: 'push',
      previousCommitSha,
      changedPaths: ['src/a.ts'],
      isDefaultBranch: value,
    });
  });

  const PULL_REQUEST = {
    number: 7,
    state: 'open',
    draft: false,
    reportedAt: '2026-12-01T09:00:00Z',
  } as const;

  it('a pull request is sent as given, and left out when there is none (MOTIR-13712)', async () => {
    const fetchMock = stubFetch(() => jsonResponse({ jobId: 'job_6' }, 202));
    await handOffCodeGraphIndex({
      ...COMMON,
      kind: 'refresh',
      isDefaultBranch: false,
      pullRequest: PULL_REQUEST,
    });
    expect(sentBody(fetchMock)).toHaveProperty('pullRequest', PULL_REQUEST);
    fetchMock.mockClear();
    await handOffCodeGraphIndex({ ...COMMON, kind: 'refresh' });
    expect(sentBody(fetchMock)).not.toHaveProperty('pullRequest');
  });

  it('409 codegraph_no_open_pull_request is a settled answer, not an error', async () => {
    stubFetch(() =>
      jsonResponse(
        { code: 'codegraph_no_open_pull_request', status: 409, title: 'No open pull request' },
        409,
      ),
    );
    await expect(
      handOffCodeGraphIndex({ ...COMMON, kind: 'refresh', pullRequest: PULL_REQUEST }),
    ).resolves.toEqual({ outcome: 'no_open_pull_request' });
  });

  it('429 rate_limited is the registration retry, not an error', async () => {
    stubFetch(() =>
      jsonResponse({ code: 'rate_limited', status: 429, title: 'retry shortly' }, 429),
    );
    await expect(handOffCodeGraphIndex({ ...COMMON, kind: 'first_index' })).resolves.toEqual({
      outcome: 'registration_in_progress',
    });
  });

  it('a 400 is the typed bad-request error and does not repeat the source URL', async () => {
    stubFetch(() =>
      jsonResponse(
        {
          code: 'validation_failed',
          status: 400,
          title: 'invalid',
          detail: 'sourceUrl must be an https URL',
        },
        400,
      ),
    );
    const error = (await handOffCodeGraphIndex({ ...COMMON, kind: 'first_index' }).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error).toBeInstanceOf(MotirAiBadRequestError);
    expect(`${error.message} ${String(error.stack)}`).not.toContain('bearer-secret-123');
  });

  it('a 5xx refusal is the typed unavailable error and does not repeat the source URL', async () => {
    stubFetch(() =>
      jsonResponse(
        {
          code: 'ai_job_failed',
          status: 502,
          title: 'refused',
          detail: 'code-graph service refused the index call',
        },
        502,
      ),
    );
    const error = (await handOffCodeGraphIndex({ ...COMMON, kind: 'first_index' }).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error).toBeInstanceOf(MotirAiUnavailableError);
    expect(`${error.message} ${String(error.stack)}`).not.toContain('bearer-secret-123');
  });

  it.each([[null], [{}], [{ jobId: '' }], [{ jobId: 7 }]])(
    'a 2xx with no job id (%j) is unavailable',
    async (body) => {
      stubFetch(() => jsonResponse(body, 202));
      await expect(handOffCodeGraphIndex({ ...COMMON, kind: 'first_index' })).rejects.toThrow(
        new MotirAiUnavailableError(
          'motir-ai returned no job id from POST /v1/code-graph/index-handoff',
        ),
      );
    },
  );
});

const PUBLISHED = {
  state: 'indexed',
  indexedCommit: { commit: COMMIT, publishedAt: '2026-11-22T10:00:00.000Z', searchIndex: null },
  inProgressJob: {
    jobId: 'job_9',
    kind: 'push',
    commit: null,
    ref: null,
    state: 'queued',
    enqueuedAt: '2026-11-22T10:01:00.000Z',
    startedAt: null,
  },
  lastFailure: {
    reason: 'fetch_failed',
    commit: null,
    kind: 'first_index',
    message: 'fetch failed',
    failedAt: '2026-11-22T09:00:00.000Z',
  },
  firstIndex: null,
  preciseSkip: null,
};

describe('readCodeGraphIndexStatus', () => {
  it('GETs by organisation and repository and answers the four fields', async () => {
    const fetchMock = stubFetch(() => jsonResponse(PUBLISHED));

    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org 1', repoRef: 'moooon/motir-core' }),
    ).resolves.toEqual(PUBLISHED);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      'https://ai.example.test/v1/code-graph/index-status',
    );
    expect(parsed.searchParams.get('coreOrganizationId')).toBe('org 1');
    expect(parsed.searchParams.get('repoRef')).toBe('moooon/motir-core');
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer svc-token');
  });

  it('a never-indexed repository answers its nulls', async () => {
    const empty = {
      state: 'not_indexed',
      indexedCommit: null,
      inProgressJob: null,
      lastFailure: null,
      firstIndex: null,
      preciseSkip: null,
    };
    stubFetch(() => jsonResponse(empty));
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'a/b' }),
    ).resolves.toEqual(empty);
  });

  it('absent object fields read as null, and only the named members are kept', async () => {
    stubFetch(() =>
      jsonResponse({
        state: 'indexed',
        indexedCommit: { ...PUBLISHED.indexedCommit, extra: 'dropped' },
      }),
    );
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'a/b' }),
    ).resolves.toEqual({
      state: 'indexed',
      indexedCommit: PUBLISHED.indexedCommit,
      inProgressJob: null,
      lastFailure: null,
      firstIndex: null,
      preciseSkip: null,
    });
  });

  it('a service that predates searchIndex (no key) reads it as null', async () => {
    const { searchIndex: _omitted, ...older } = PUBLISHED.indexedCommit;
    stubFetch(() => jsonResponse({ ...PUBLISHED, indexedCommit: older }));
    const status = await readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'a/b' });
    expect(status.indexedCommit?.searchIndex).toBeNull();
  });

  it('passes indexedCommit.searchIndex through under its own names, job and failure included (MOTIR-12245)', async () => {
    const searchIndex = {
      state: 'building',
      answeringCommit: null,
      incompleteLayers: 2,
      incompleteSince: '2026-11-28T09:12:00.000Z',
      job: {
        jobId: '7c1e4b2a-0000-4000-8000-000000000001',
        commit: COMMIT,
        state: 'running',
        enqueuedAt: '2026-12-02T21:57:00.000Z',
        startedAt: '2026-12-02T21:58:00.000Z',
        extra: 'dropped',
      },
      lastFailure: {
        reason: 'search_index_failed',
        commit: COMMIT,
        message: 'canceling statement due to statement timeout',
        failedAt: '2026-12-02T21:52:00.000Z',
      },
    };
    stubFetch(() =>
      jsonResponse({ ...PUBLISHED, indexedCommit: { ...PUBLISHED.indexedCommit, searchIndex } }),
    );
    const status = await readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'a/b' });
    const { extra: _dropped, ...job } = searchIndex.job;
    expect(status.indexedCommit?.searchIndex).toEqual({ ...searchIndex, job });
  });

  it('a searchIndex with no job and no failure reads both as null', async () => {
    const searchIndex = {
      state: 'missing',
      answeringCommit: null,
      incompleteLayers: 1,
      incompleteSince: null,
    };
    stubFetch(() =>
      jsonResponse({ ...PUBLISHED, indexedCommit: { ...PUBLISHED.indexedCommit, searchIndex } }),
    );
    const status = await readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'a/b' });
    expect(status.indexedCommit?.searchIndex).toEqual({
      ...searchIndex,
      job: null,
      lastFailure: null,
    });
  });

  it('a timeoutMs shortens the read deadline to a timeout error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'a/b', timeoutMs: 5 }),
    ).rejects.toThrow('motir-ai did not respond within 5ms');
  });

  const SEARCH_INDEX = {
    state: 'building',
    answeringCommit: 'b'.repeat(40),
    incompleteLayers: 0,
    incompleteSince: null,
    job: null,
    lastFailure: null,
  };
  const withSearchIndex = (searchIndex: unknown) => ({
    ...PUBLISHED,
    indexedCommit: { ...PUBLISHED.indexedCommit, searchIndex },
  });

  it.each([
    ['indexedCommit.searchIndex', withSearchIndex('complete')],
    ['indexedCommit.searchIndex', withSearchIndex([])],
    ['indexedCommit.searchIndex.state', withSearchIndex({ ...SEARCH_INDEX, state: null })],
    [
      'indexedCommit.searchIndex.answeringCommit',
      withSearchIndex({ ...SEARCH_INDEX, answeringCommit: 1 }),
    ],
    [
      'indexedCommit.searchIndex.incompleteLayers',
      withSearchIndex({ ...SEARCH_INDEX, incompleteLayers: -1 }),
    ],
    [
      'indexedCommit.searchIndex.incompleteLayers',
      withSearchIndex({ ...SEARCH_INDEX, incompleteLayers: 1.5 }),
    ],
    [
      'indexedCommit.searchIndex.incompleteSince',
      withSearchIndex({ ...SEARCH_INDEX, incompleteSince: 7 }),
    ],
    ['indexedCommit.searchIndex.job', withSearchIndex({ ...SEARCH_INDEX, job: 'job' })],
    [
      'indexedCommit.searchIndex.job.commit',
      withSearchIndex({
        ...SEARCH_INDEX,
        job: { jobId: 'j', commit: null, state: 'queued', enqueuedAt: 'x', startedAt: null },
      }),
    ],
    [
      'indexedCommit.searchIndex.lastFailure.message',
      withSearchIndex({
        ...SEARCH_INDEX,
        lastFailure: { reason: 'r', commit: 'c', message: null, failedAt: 'x' },
      }),
    ],
  ])('a malformed %s is unavailable, naming the field', async (field, body) => {
    stubFetch(() => jsonResponse(body));
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'a/b' }),
    ).rejects.toThrow(
      new MotirAiUnavailableError(
        `motir-ai returned a malformed '${field}' from GET /v1/code-graph/index-status`,
      ),
    );
  });

  it.each([
    ['body', null],
    ['body', []],
    ['state', { ...PUBLISHED, state: 3 }],
    ['indexedCommit', { ...PUBLISHED, indexedCommit: 'abc' }],
    ['indexedCommit', { ...PUBLISHED, indexedCommit: [] }],
    ['indexedCommit.commit', { ...PUBLISHED, indexedCommit: { publishedAt: 'x' } }],
    [
      'inProgressJob.startedAt',
      { ...PUBLISHED, inProgressJob: { ...PUBLISHED.inProgressJob, startedAt: 1 } },
    ],
    [
      'lastFailure.message',
      { ...PUBLISHED, lastFailure: { ...PUBLISHED.lastFailure, message: null } },
    ],
  ])('a malformed %s is unavailable, naming the field', async (field, body) => {
    stubFetch(() => jsonResponse(body));
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'a/b' }),
    ).rejects.toThrow(
      new MotirAiUnavailableError(
        `motir-ai returned a malformed '${field}' from GET /v1/code-graph/index-status`,
      ),
    );
  });

  it('a refusal is the typed error', async () => {
    stubFetch(() =>
      jsonResponse(
        { code: 'validation_failed', status: 400, title: 'bad', detail: 'repoRef' },
        400,
      ),
    );
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'nope' }),
    ).rejects.toBeInstanceOf(MotirAiBadRequestError);
  });
});
