import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MotirAiBadRequestError,
  MotirAiCodeGraphRefusedError,
  MotirAiCodeGraphUnavailableError,
  MotirAiTimeoutError,
  MotirAiUnauthorizedError,
  MotirAiUnavailableError,
} from '@/lib/ai/errors';
import { listCodeGraphUnreportedBranches } from '@/lib/ai/motirAiClient';

// The unreported-branches read (MOTIR-13543), against motir-ai's contract
// (MOTIR-13542, `docs/contract.md`). `fetch` is stubbed at the HTTP boundary.

const INPUT = { coreOrganizationId: 'org_1', repoRef: 'moooon/web' };
const PAGE = {
  branches: [
    { ref: 'feature/a', lastPushedAt: '2026-12-01T10:00:00.000Z' },
    { ref: 'fix/b', lastPushedAt: '2026-12-02T10:00:00.000Z' },
  ],
  nextCursor: 'Zml4L2I',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });
}

function stubFetch(response: () => Response) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => response());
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

describe('listCodeGraphUnreportedBranches', () => {
  it('GETs the relay with the service token and the scope, and no limit or cursor unless given', async () => {
    const fetchMock = stubFetch(() => jsonResponse(PAGE));
    expect(await listCodeGraphUnreportedBranches(INPUT)).toEqual({ kind: 'page', ...PAGE });
    const [url, init] = fetchMock.mock.calls[0]!;
    const sent = new URL(url);
    expect(`${sent.origin}${sent.pathname}`).toBe(
      'https://ai.example.test/v1/code-graph/unreported-branches',
    );
    expect(Object.fromEntries(sent.searchParams)).toEqual({
      coreOrganizationId: 'org_1',
      repoRef: 'moooon/web',
    });
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer svc-token' });
    expect(init.body).toBeUndefined();
  });

  it('sends the cursor unchanged and the limit when one is given', async () => {
    const fetchMock = stubFetch(() => jsonResponse({ branches: [], nextCursor: null }));
    expect(
      await listCodeGraphUnreportedBranches({ ...INPUT, limit: 25, cursor: 'a/b+c=d' }),
    ).toEqual({ kind: 'page', branches: [], nextCursor: null });
    const sent = new URL(fetchMock.mock.calls[0]![0]);
    expect(Object.fromEntries(sent.searchParams)).toEqual({
      coreOrganizationId: 'org_1',
      repoRef: 'moooon/web',
      limit: '25',
      cursor: 'a/b+c=d',
    });
  });

  it('keeps only the contracted fields of a branch', async () => {
    stubFetch(() =>
      jsonResponse({
        branches: [{ ref: 'x', lastPushedAt: 't', tenantId: 'leak' }],
        nextCursor: null,
      }),
    );
    expect(await listCodeGraphUnreportedBranches(INPUT)).toEqual({
      kind: 'page',
      branches: [{ ref: 'x', lastPushedAt: 't' }],
      nextCursor: null,
    });
  });

  it.each([
    [
      'a bare text 404 from a motir-ai without the route',
      () => new Response('404 Not Found', { status: 404 }),
    ],
    ['a problem 404', () => problem('not_found', 404)],
    ['an empty 404', () => new Response(null, { status: 404 })],
    ['codegraph_route_not_available at 409', () => problem('codegraph_route_not_available', 409)],
    ['codegraph_route_not_available at 503', () => problem('codegraph_route_not_available', 503)],
  ])('answers not_available for %s, never an empty page', async (_name, response) => {
    stubFetch(response);
    expect(await listCodeGraphUnreportedBranches(INPUT)).toEqual({ kind: 'not_available' });
  });

  it('throws the named refusal for a repository the code graph has not registered', async () => {
    stubFetch(() => problem('codegraph_repository_not_registered', 409));
    const err = await listCodeGraphUnreportedBranches(INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MotirAiCodeGraphRefusedError);
    expect(err).toMatchObject({ problemCode: 'codegraph_repository_not_registered' });
  });

  it('throws the code-graph unavailable error for a 503 codegraph_unavailable', async () => {
    stubFetch(() => problem('codegraph_unavailable', 503));
    await expect(listCodeGraphUnreportedBranches(INPUT)).rejects.toBeInstanceOf(
      MotirAiCodeGraphUnavailableError,
    );
  });

  it('throws through errorFromProblem for every other refusal', async () => {
    stubFetch(() => problem('conflict', 409, 'org_erased: gone'));
    await expect(listCodeGraphUnreportedBranches(INPUT)).rejects.toBeInstanceOf(
      MotirAiBadRequestError,
    );
    stubFetch(() =>
      problem('validation_error', 400, 'limit must be a whole number from 1 to 500.'),
    );
    await expect(listCodeGraphUnreportedBranches(INPUT)).rejects.toThrow(
      'limit must be a whole number from 1 to 500.',
    );
    stubFetch(() => problem('service_unauthorized', 401));
    await expect(listCodeGraphUnreportedBranches(INPUT)).rejects.toBeInstanceOf(
      MotirAiUnauthorizedError,
    );
    stubFetch(() => new Response('bad gateway', { status: 502 }));
    await expect(listCodeGraphUnreportedBranches(INPUT)).rejects.toBeInstanceOf(
      MotirAiUnavailableError,
    );
  });

  it.each([
    ['a body that is not an object', []],
    ['a null body', null],
    ['no branches array', { nextCursor: null }],
    ['branches that is not an array', { branches: {}, nextCursor: null }],
    ['a branch that is null', { branches: [null], nextCursor: null }],
    [
      'a branch without a string ref',
      { branches: [{ ref: 1, lastPushedAt: 't' }], nextCursor: null },
    ],
    ['a branch without a string lastPushedAt', { branches: [{ ref: 'x' }], nextCursor: null }],
    ['a nextCursor that is neither a string nor null', { branches: [], nextCursor: 7 }],
    ['no nextCursor', { branches: [] }],
  ])('throws MotirAiUnavailableError for a 200 with %s', async (_name, body) => {
    stubFetch(() => jsonResponse(body));
    const err = await listCodeGraphUnreportedBranches(INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MotirAiUnavailableError);
    expect((err as Error).message).toContain('GET /v1/code-graph/unreported-branches');
  });

  it('throws MotirAiUnavailableError for a 200 that is not JSON', async () => {
    stubFetch(() => new Response('<html>', { status: 200 }));
    await expect(listCodeGraphUnreportedBranches(INPUT)).rejects.toBeInstanceOf(
      MotirAiUnavailableError,
    );
  });

  it('a transport failure and its own deadline are unavailable errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await expect(listCodeGraphUnreportedBranches(INPUT)).rejects.toBeInstanceOf(
      MotirAiUnavailableError,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    await expect(
      listCodeGraphUnreportedBranches({ ...INPUT, timeoutMs: 5 }),
    ).rejects.toBeInstanceOf(MotirAiTimeoutError);
  });
});
