import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MotirAiCodeGraphUnavailableError,
  MotirAiFirstIndexResumeRefusedError,
  MotirAiJobNotFoundError,
  MotirAiUnavailableError,
} from '@/lib/ai/errors';
import {
  firstIndexOf,
  readCodeGraphIndexStatus,
  resumeCodeGraphFirstIndex,
} from '@/lib/ai/motirAiClient';

// A repository's FIRST index on the status read, and the resume of a failed one
// (MOTIR-12758), against motir-ai's routes (MOTIR-12756, `docs/contract.md`). The
// resume's source URL is a bearer secret: every refusal arm checks no error repeats it.

const SECRET = 'https://codeload.example.test/archive.tar.gz?token=bearer-secret-456';
const COMMIT = 'c'.repeat(40);
const RESUME = { coreOrganizationId: 'org_1', repoRef: 'moooon/motir-core', sourceUrl: SECRET };

const RUNNING = {
  commit: COMMIT,
  stage: 'parse',
  state: 'running',
  startedAt: '2026-12-09T10:00:00.000Z',
  progress: { parse: { done: 120, total: 400 }, load: null },
  failedStage: null,
  reason: null,
  message: null,
  failedAt: null,
  resumeFrom: null,
};

const FAILED = {
  ...RUNNING,
  stage: 'load',
  state: 'failed',
  progress: { parse: { done: 400, total: 400 }, load: { done: 3, total: 9 } },
  failedStage: 'load',
  reason: 'load_failed',
  message: 'the load ran out of time',
  failedAt: '2026-12-09T10:20:00.000Z',
  resumeFrom: 'load',
};

const STATUS = {
  state: 'indexing',
  indexedCommit: null,
  inProgressJob: null,
  lastFailure: null,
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

const leaksNoSecret = (error: Error) =>
  expect(`${error.message} ${String(error.stack)}`).not.toContain('bearer-secret-456');

beforeEach(() => {
  vi.stubEnv('MOTIR_AI_URL', 'https://ai.example.test');
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('firstIndexOf', () => {
  it.each([[undefined], [null]])('reads %j as no first index', (value) => {
    expect(firstIndexOf(value)).toBeNull();
  });

  it.each([RUNNING, FAILED, { ...RUNNING, stage: 'complete', state: 'complete' }])(
    'reads the contracted shape as itself (%#)',
    (value) => {
      expect(firstIndexOf(value)).toEqual(value);
    },
  );

  it.each([
    ['not an object', 'x', 'firstIndex'],
    ['an array', [], 'firstIndex'],
    ['an unknown stage', { ...RUNNING, stage: 'derive' }, 'firstIndex.stage'],
    ['an unknown state', { ...RUNNING, state: 'paused' }, 'firstIndex.state'],
    ['no commit', { ...RUNNING, commit: 7 }, 'firstIndex.commit'],
    ['a complete failedStage', { ...FAILED, failedStage: 'complete' }, 'firstIndex.failedStage'],
    ['an unknown resumeFrom', { ...FAILED, resumeFrom: 'nowhere' }, 'firstIndex.resumeFrom'],
    ['no progress', { ...RUNNING, progress: null }, 'firstIndex.progress'],
    ['an array progress', { ...RUNNING, progress: [] }, 'firstIndex.progress'],
    [
      'a count that is not an object',
      { ...RUNNING, progress: { parse: 4, load: null } },
      'firstIndex.progress.parse',
    ],
    [
      'a negative done',
      { ...RUNNING, progress: { parse: { done: -1, total: 4 }, load: null } },
      'firstIndex.progress.parse.done',
    ],
    [
      'a fractional total',
      { ...RUNNING, progress: { parse: null, load: { done: 1, total: 2.5 } } },
      'firstIndex.progress.load.total',
    ],
  ])('refuses %s, naming %s', (_label, value, field) => {
    expect(() => firstIndexOf(value)).toThrow(MotirAiUnavailableError);
    expect(() => firstIndexOf(value)).toThrow(`'${field}'`);
  });
});

describe('readCodeGraphIndexStatus — firstIndex', () => {
  it('answers the first index the status carries', async () => {
    stubFetch(() => jsonResponse({ ...STATUS, firstIndex: FAILED }));
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'moooon/motir-core' }),
    ).resolves.toMatchObject({ firstIndex: FAILED });
  });

  it('reads an absent first index as null', async () => {
    stubFetch(() => jsonResponse(STATUS));
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'moooon/motir-core' }),
    ).resolves.toMatchObject({ firstIndex: null });
  });

  it('refuses a malformed first index rather than coercing it', async () => {
    stubFetch(() => jsonResponse({ ...STATUS, firstIndex: { ...RUNNING, stage: 'x' } }));
    await expect(
      readCodeGraphIndexStatus({ coreOrganizationId: 'org_1', repoRef: 'moooon/motir-core' }),
    ).rejects.toThrow("'firstIndex.stage'");
  });
});

describe('resumeCodeGraphFirstIndex', () => {
  it('POSTs the scope and the source with the service token, and answers where it resumed', async () => {
    const resumed = { ...FAILED, state: 'running', failedStage: null, resumeFrom: null };
    const fetchMock = stubFetch(() =>
      jsonResponse({ resumedFrom: 'load', jobIds: ['job_1'], firstIndex: resumed }, 202),
    );

    await expect(resumeCodeGraphFirstIndex(RESUME)).resolves.toEqual({
      resumedFrom: 'load',
      firstIndex: resumed,
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ai.example.test/v1/code-graph/first-index/resume');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer svc-token');
    expect(JSON.parse(String(init.body))).toEqual(RESUME);
  });

  it.each(['nothing_to_resume', 'already_running'] as const)(
    'a 409 %s is the resume refusal carrying its code',
    async (code) => {
      stubFetch(() => problem(code, 409));
      const error = (await resumeCodeGraphFirstIndex(RESUME).catch((e: unknown) => e)) as Error;
      expect(error).toBeInstanceOf(MotirAiFirstIndexResumeRefusedError);
      expect((error as MotirAiFirstIndexResumeRefusedError).problemCode).toBe(code);
      leaksNoSecret(error);
    },
  );

  it('a 404 is job-not-found', async () => {
    stubFetch(() => problem('not_found', 404));
    const error = (await resumeCodeGraphFirstIndex(RESUME).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(MotirAiJobNotFoundError);
    leaksNoSecret(error);
  });

  it('a 503 is the code graph being unavailable', async () => {
    stubFetch(() => problem('codegraph_unavailable', 503));
    const error = (await resumeCodeGraphFirstIndex(RESUME).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(MotirAiCodeGraphUnavailableError);
    leaksNoSecret(error);
  });

  it.each([
    ['no body', null, 'body'],
    ['an array body', [], 'body'],
    ['no resumedFrom', { firstIndex: RUNNING }, 'resumedFrom'],
    ['a complete resumedFrom', { resumedFrom: 'complete', firstIndex: RUNNING }, 'resumedFrom'],
    ['no first index', { resumedFrom: 'parse', firstIndex: null }, 'firstIndex'],
    [
      'a malformed first index',
      { resumedFrom: 'parse', firstIndex: { ...RUNNING, state: 'x' } },
      'firstIndex',
    ],
  ])('a 202 with %s is malformed', async (_label, body, field) => {
    stubFetch(() => jsonResponse(body, 202));
    const error = (await resumeCodeGraphFirstIndex(RESUME).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(MotirAiUnavailableError);
    expect(error.message).toContain(
      `motir-ai returned a malformed '${field}' from POST /v1/code-graph/first-index/resume`,
    );
    leaksNoSecret(error);
  });

  it('a 202 that is not JSON is malformed', async () => {
    stubFetch(() => new Response('nope', { status: 202 }));
    await expect(resumeCodeGraphFirstIndex(RESUME)).rejects.toThrow("malformed 'body'");
  });
});
