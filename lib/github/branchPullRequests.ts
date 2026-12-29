import { githubFetch } from '@/lib/github/githubFetch';
import { classifyOpenPullRequest } from '@/lib/github/openPullRequests';
import {
  MAX_ATTEMPTS,
  backoffMs,
  retryDelayMs,
  sleep,
  type GithubCallSite,
  type GithubCallerContext,
} from './restRetry';

// ONE BRANCH, AS GITHUB HOLDS IT NOW (MOTIR-13543 · bug MOTIR-13537) — the two reads
// the code-graph branch reconcile makes for a branch the code graph keeps with no
// pull-request report: the branch's pull requests in every state, and whether the
// branch still exists.
//
// A sibling of `openPullRequests.ts`, not a flag on it: that leaf walks a
// repository's OPEN pull requests with no head filter. This one asks about ONE head
// with `state=all`, and keeps the state and the merge time. It shares that leaf's
// same-repository classifier (`classifyOpenPullRequest`), the counted fetch door
// (`githubFetch`) and the retry policy (`./restRetry`).
//
// ⚠️ WHAT THESE READS DECIDE CANNOT BE UNDONE. A branch answered "no pull request"
// and "gone" is retired from the code graph. So a row is kept only when it is
// certainly a pull request of THIS head in THIS repository, and only a 404 says a
// branch is gone: every other answer leaves it alone or throws.

const GITHUB_API = 'https://api.github.com';

/** Per-request deadline: a background pass, nothing upstream holds a connection. */
const GITHUB_TIMEOUT_MS = 30_000;

/** GitHub's maximum page size. One page is read: a head with more is reported truncated. */
export const BRANCH_PULL_REQUESTS_PER_PAGE = 100;

/** One same-repository pull request of the branch, as the forward needs it. */
export interface BranchPullRequest {
  number: number;
  state: 'open' | 'closed' | 'merged';
  /** Present, and true, exactly when it is open and a draft (MOTIR-13718). */
  draft?: true;
  /** `updated_at`, kept as GitHub wrote it. */
  updatedAt: string;
  /** `merged_at` as GitHub wrote it; present exactly when `state` is `merged`. */
  mergedAt?: string;
}

/** What GitHub lists for one head. */
export interface BranchPullRequestList {
  /** The same-repository pull requests of the branch, in host order. */
  pullRequests: BranchPullRequest[];
  /** Rows whose head lives in another repository, or whose fork was deleted. */
  forks: number;
  /** Same-repository rows that cannot be read as a pull request of this branch. */
  malformed: number;
  /** Whether the page was full, so the head may hold more than was read. */
  truncated: boolean;
}

/** A branch's state could not be read: names the repository and the status, so the
 *  reconcile records it on that repository and moves on. Never carries the token. */
export class BranchPullRequestReadError extends Error {
  readonly code = 'BRANCH_PR_READ_FAILED' as const;
  constructor(
    readonly repoRef: string,
    readonly status: number | null,
    detail: string,
  ) {
    super(`Could not read ${repoRef} branch state${status ? ` (${status})` : ''}: ${detail}`);
    this.name = 'BranchPullRequestReadError';
  }
}

/** A row's `merged_at`: a time GitHub wrote, `null` for none, `undefined` when unreadable. */
function readMergedAt(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

/**
 * Classify one listed row against the repository's GitHub id and the branch asked
 * for. A same-repository row is kept only when its head IS the branch (the host
 * ignores a head filter it cannot parse and answers every pull request), its state
 * is `open` or `closed`, and a `merged_at` it carries is a time.
 */
export function classifyBranchPullRequest(
  raw: unknown,
  providerRepoId: string,
  branch: string,
): { kind: 'pull_request'; pr: BranchPullRequest } | { kind: 'fork' } | { kind: 'malformed' } {
  const read = classifyOpenPullRequest(raw, providerRepoId);
  if (read.kind !== 'report') return read;
  if (read.pr.headRef !== branch) return { kind: 'malformed' };
  const row = raw as Record<string, unknown>;
  const { number, draft, updatedAt } = read.pr;
  if (row['state'] === 'open')
    return {
      kind: 'pull_request',
      pr: { number, state: 'open', ...(draft ? { draft: true as const } : {}), updatedAt },
    };
  const mergedAt = readMergedAt(row['merged_at']);
  if (row['state'] !== 'closed' || mergedAt === undefined) return { kind: 'malformed' };
  return {
    kind: 'pull_request',
    pr:
      mergedAt === null
        ? { number, state: 'closed', updatedAt }
        : { number, state: 'merged', updatedAt, mergedAt },
  };
}

/**
 * One GET on the shared retry policy. Answers the response when it is a 2xx or one
 * of `settled` statuses; a host that cannot be reached, keeps throttling or answers
 * anything else throws {@link BranchPullRequestReadError}.
 */
async function get(
  token: string,
  url: string,
  site: GithubCallSite,
  repoRef: string,
  settled: (status: number) => boolean,
): Promise<Response> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let res: Response;
    try {
      res = await githubFetch(
        site,
        url,
        {
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'motir',
          },
          signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
        },
        attempt,
      );
    } catch (err) {
      if (attempt === MAX_ATTEMPTS)
        throw new BranchPullRequestReadError(
          repoRef,
          null,
          err instanceof Error ? err.message : 'unreachable',
        );
      await sleep(backoffMs(attempt));
      continue;
    }

    if (res.ok || settled(res.status)) return res;

    const delay = retryDelayMs(res.status, res.headers, attempt, Date.now());
    if (delay === null || attempt === MAX_ATTEMPTS)
      throw new BranchPullRequestReadError(
        repoRef,
        res.status,
        delay === null ? 'not retryable' : 'still throttled after the retry budget',
      );
    await sleep(delay);
  }

  /* v8 ignore next 2 -- unreachable: the loop returns or throws on its last attempt */
  throw new BranchPullRequestReadError(repoRef, null, 'retry loop exhausted');
}

/**
 * List the pull requests whose head is `branch` in `owner/name`, in every state:
 * one page of `GET /repos/{owner}/{name}/pulls?head={owner}:{branch}&state=all`.
 * The head filter matches heads owned by `owner`; a fork under the same owner is
 * still told apart by its repository id.
 */
export async function listBranchPullRequests(
  token: string,
  owner: string,
  name: string,
  providerRepoId: string,
  branch: string,
  context: GithubCallerContext,
): Promise<BranchPullRequestList> {
  const repoRef = `${owner}/${name}`;
  const url =
    `${GITHUB_API}/repos/${owner}/${name}/pulls` +
    `?head=${encodeURIComponent(`${owner}:${branch}`)}` +
    `&state=all&per_page=${BRANCH_PULL_REQUESTS_PER_PAGE}`;
  const res = await get(token, url, { ...context, repository: repoRef }, repoRef, () => false);
  const rows: unknown = await res.json().catch(() => null);
  if (!Array.isArray(rows))
    throw new BranchPullRequestReadError(repoRef, res.status, 'expected a JSON array');

  const list: BranchPullRequestList = {
    pullRequests: [],
    forks: 0,
    malformed: 0,
    truncated: rows.length >= BRANCH_PULL_REQUESTS_PER_PAGE,
  };
  for (const row of rows) {
    const read = classifyBranchPullRequest(row, providerRepoId, branch);
    if (read.kind === 'pull_request') list.pullRequests.push(read.pr);
    else if (read.kind === 'fork') list.forks += 1;
    else list.malformed += 1;
  }
  return list;
}

/**
 * Whether `branch` exists in `owner/name` now: `GET /repos/{owner}/{name}/branches/
 * {branch}`. Only a 404 is `false`. Any 2xx or 3xx (the host answers a renamed
 * branch 301) is `true`, because a branch answered gone is retired for good.
 *
 * Ask only about a repository this token has just read: a repository the token
 * cannot see answers 404 too.
 */
export async function readBranchExists(
  token: string,
  owner: string,
  name: string,
  branch: string,
  context: GithubCallerContext,
): Promise<boolean> {
  const repoRef = `${owner}/${name}`;
  const url = `${GITHUB_API}/repos/${owner}/${name}/branches/${encodeURIComponent(branch)}`;
  const res = await get(
    token,
    url,
    { ...context, repository: repoRef },
    repoRef,
    (status) => status === 404 || (status >= 300 && status < 400),
  );
  // The status is the answer; release the body rather than leave the socket held.
  await res.body?.cancel();
  return res.status !== 404;
}
