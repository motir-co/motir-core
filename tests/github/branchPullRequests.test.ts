import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRANCH_PULL_REQUESTS_PER_PAGE,
  BranchPullRequestReadError,
  classifyBranchPullRequest,
  listBranchPullRequests,
  readBranchExists,
} from '@/lib/github/branchPullRequests';
import { MAX_ATTEMPTS } from '@/lib/github/restRetry';

// The branch-state READ leaf (MOTIR-13543 · bug MOTIR-13537): which endpoints are
// asked, which rows are pull requests of the branch, and what each host answer
// means. `fetch` is stubbed; no database.

const SITE = { caller: 'codeGraphBranchReconcile', installationId: '144235820' } as const;
const OWNER = 'moooon';
const NAME = 'acme';
const REPO_ID = '555';
const TOKEN = 'ghs_secret_token';
const UPDATED = '2026-12-20T10:00:00Z';
const MERGED = '2026-12-20T09:59:00Z';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** One row as `GET /repos/{o}/{n}/pulls?head=…&state=all` returns it. */
function ghPull(
  number: number,
  over: Record<string, unknown> = {},
  head: { ref?: string; repoId?: number | null } = {},
): Record<string, unknown> {
  return {
    number,
    state: 'open',
    updated_at: UPDATED,
    merged_at: null,
    head: {
      ref: head.ref ?? 'feature/a',
      repo: head.repoId === null ? null : { id: head.repoId ?? Number(REPO_ID) },
    },
    ...over,
  };
}

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });

/** Settle a call, advancing fake timers so backoff sleeps resolve at once. */
async function settle<T>(call: Promise<T>): Promise<T> {
  let done = false;
  const tracked = call.finally(() => {
    done = true;
  });
  tracked.catch(() => {});
  for (let i = 0; i < 100 && !done; i += 1) await vi.advanceTimersByTimeAsync(60_000);
  return tracked;
}

const list = (branch = 'feature/a') =>
  settle(listBranchPullRequests(TOKEN, OWNER, NAME, REPO_ID, branch, SITE));
const exists = (branch = 'feature/a') => settle(readBranchExists(TOKEN, OWNER, NAME, branch, SITE));

describe('classifyBranchPullRequest', () => {
  const classify = (row: unknown) => classifyBranchPullRequest(row, REPO_ID, 'feature/a');

  it('reads an open, a closed and a merged pull request of the branch', () => {
    expect(classify(ghPull(1))).toEqual({
      kind: 'pull_request',
      pr: { number: 1, state: 'open', updatedAt: UPDATED },
    });
    // MOTIR-13718: a draft keeps its flag; a closed one has none to keep.
    expect(classify(ghPull(1, { draft: true }))).toEqual({
      kind: 'pull_request',
      pr: { number: 1, state: 'open', draft: true, updatedAt: UPDATED },
    });
    expect(classify(ghPull(2, { state: 'closed', draft: true }))).toEqual({
      kind: 'pull_request',
      pr: { number: 2, state: 'closed', updatedAt: UPDATED },
    });
    expect(classify(ghPull(3, { state: 'closed', merged_at: MERGED }))).toEqual({
      kind: 'pull_request',
      pr: { number: 3, state: 'merged', updatedAt: UPDATED, mergedAt: MERGED },
    });
    // A closed row that carries no `merged_at` member at all is closed.
    const bare = ghPull(4, { state: 'closed' });
    delete bare['merged_at'];
    expect(classify(bare)).toMatchObject({ pr: { state: 'closed' } });
  });

  it('a head in another repository, or in a deleted fork, is a fork', () => {
    expect(classify(ghPull(1, {}, { repoId: 999 }))).toEqual({ kind: 'fork' });
    expect(classify(ghPull(1, {}, { repoId: null }))).toEqual({ kind: 'fork' });
  });

  it.each([
    ['a state that is neither open nor closed', ghPull(1, { state: 'draft' })],
    ['no state', ghPull(1, { state: undefined })],
    ['a merged_at that is not a time', ghPull(1, { state: 'closed', merged_at: 'soon' })],
    ['a merged_at that is not a string', ghPull(1, { state: 'closed', merged_at: 7 })],
    ['no parseable updated_at', ghPull(1, { updated_at: 'yesterday' })],
    ['no number', ghPull(1, { number: undefined })],
    ['a head that is another branch', ghPull(1, {}, { ref: 'feature/b' })],
    ['no head', { number: 1, state: 'open', updated_at: UPDATED }],
    ['a row that is not an object', 'row'],
  ])('%s is malformed, never guessed', (_name, row) => {
    expect(classify(row)).toEqual({ kind: 'malformed' });
  });
});

describe('listBranchPullRequests', () => {
  it('asks for the head in every state, one page, with the token and the API version', async () => {
    fetchMock.mockResolvedValue(json([]));
    await list('fix/login page');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://api.github.com/repos/moooon/acme/pulls' +
        '?head=moooon%3Afix%2Flogin%20page&state=all&per_page=100',
    );
    expect(init.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    });
  });

  it('keeps the same-repository pull requests in host order and counts the rest', async () => {
    fetchMock.mockResolvedValue(
      json([
        ghPull(7, { state: 'closed', merged_at: MERGED }),
        ghPull(8),
        ghPull(9, {}, { repoId: 999 }),
        ghPull(10, {}, { repoId: null }),
        ghPull(11, { state: 'locked' }),
        ghPull(12, { state: 'closed' }),
      ]),
    );
    expect(await list()).toEqual({
      pullRequests: [
        { number: 7, state: 'merged', updatedAt: UPDATED, mergedAt: MERGED },
        { number: 8, state: 'open', updatedAt: UPDATED },
        { number: 12, state: 'closed', updatedAt: UPDATED },
      ],
      forks: 2,
      malformed: 1,
      truncated: false,
    });
  });

  it('reports a full page as truncated', async () => {
    fetchMock.mockResolvedValue(
      json(Array.from({ length: BRANCH_PULL_REQUESTS_PER_PAGE }, (_, i) => ghPull(i + 1))),
    );
    const read = await list();
    expect(read.truncated).toBe(true);
    expect(read.pullRequests).toHaveLength(BRANCH_PULL_REQUESTS_PER_PAGE);
  });

  it('retries a 429 on the shared policy, then reads the page', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('slow', { status: 429, headers: { 'retry-after': '2' } }))
      .mockResolvedValueOnce(json([ghPull(1)]));
    expect((await list()).pullRequests).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a 429 that outlasts the retry budget throws, naming the repository and the status, never the token', async () => {
    fetchMock.mockImplementation(async () => new Response('slow', { status: 429 }));
    const err = await list().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BranchPullRequestReadError);
    expect(err).toMatchObject({
      code: 'BRANCH_PR_READ_FAILED',
      repoRef: 'moooon/acme',
      status: 429,
    });
    expect((err as Error).message).toBe(
      'Could not read moooon/acme branch state (429): still throttled after the retry budget',
    );
    expect((err as Error).message).not.toContain(TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it('a 500 is retried and then throws; a 404 and a 401 throw at once', async () => {
    fetchMock.mockImplementation(async () => new Response('down', { status: 500 }));
    await expect(list()).rejects.toMatchObject({ status: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ATTEMPTS);

    for (const status of [404, 401]) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValue(new Response('{"message":"no"}', { status }));
      await expect(list()).rejects.toMatchObject({
        status,
        message: `Could not read moooon/acme branch state (${status}): not retryable`,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('a transport failure is retried, then throws with no status', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(json([]));
    expect((await list()).pullRequests).toEqual([]);

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const err = await list().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BranchPullRequestReadError);
    expect(err).toMatchObject({ status: null });
    expect((err as Error).message).toBe('Could not read moooon/acme branch state: fetch failed');
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ATTEMPTS);

    fetchMock.mockReset();
    fetchMock.mockRejectedValue('boom');
    await expect(list()).rejects.toThrow('Could not read moooon/acme branch state: unreachable');
  });

  it('a 200 that is not a JSON array throws', async () => {
    fetchMock.mockResolvedValue(json({ message: 'nope' }));
    await expect(list()).rejects.toThrow('expected a JSON array');
    fetchMock.mockResolvedValue(new Response('<html>', { status: 200 }));
    await expect(list()).rejects.toBeInstanceOf(BranchPullRequestReadError);
  });
});

describe('readBranchExists', () => {
  it('asks for the URL-encoded branch and answers true for a 200', async () => {
    fetchMock.mockResolvedValue(json({ name: 'fix/login' }));
    expect(await exists('fix/login')).toBe(true);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api.github.com/repos/moooon/acme/branches/fix%2Flogin',
    );
  });

  it('answers false for a 404 only', async () => {
    fetchMock.mockResolvedValue(new Response('{"message":"Branch not found"}', { status: 404 }));
    expect(await exists()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('answers true for a 301: a renamed branch is not gone', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 301 }));
    expect(await exists()).toBe(true);
  });

  it.each([401, 403, 410, 422])(
    'throws for a %i rather than call the branch gone',
    async (status) => {
      fetchMock.mockResolvedValue(new Response('no', { status }));
      await expect(exists()).rejects.toMatchObject({ status, repoRef: 'moooon/acme' });
    },
  );

  it('retries a 5xx and a throttle, and throws when either outlasts the budget', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('down', { status: 502 }))
      .mockResolvedValueOnce(new Response('slow', { status: 429 }))
      .mockResolvedValueOnce(new Response('{"message":"Branch not found"}', { status: 404 }));
    expect(await exists()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('down', { status: 503 }));
    await expect(exists()).rejects.toBeInstanceOf(BranchPullRequestReadError);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });
});
