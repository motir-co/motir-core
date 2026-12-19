import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/github/appAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/appAuth')>()),
  mintInstallationToken: vi.fn(async () => ({
    token: 'ghs_test',
    expiresAt: new Date(Date.now() + 3_600_000),
  })),
}));

import { getGitProvider } from '@/lib/git';
import { MergeChangeRequestError } from '@/lib/git/errors';
import type { ReadRequiredApprovalsInput } from '@/lib/git/types';

// `GitProvider.readRequiredApprovals` (MOTIR-13012): how many approvals GitHub requires
// into a branch, from rulesets AND classic branch protection, the highest winning. No
// database: the host is `fetch`, stubbed per case.

const github = getGitProvider('github');
const gitlab = getGitProvider('gitlab');

const INPUT: ReadRequiredApprovalsInput = {
  installationId: 'inst-1',
  owner: 'acme',
  name: 'web',
  branch: 'release/1.x',
};

type Route = { status: number; body?: unknown; headers?: Record<string, string> };

const PR_RULE = (count: number) => ({
  type: 'pull_request',
  parameters: { required_approving_review_count: count },
});
const PROTECTION = (count: number | null): Route => ({
  status: 200,
  body: {
    data: {
      repository: {
        ref: { refUpdateRule: count === null ? null : { requiredApprovingReviewCount: count } },
      },
    },
  },
});

function stubHost(routes: { rules: Route; graphql?: Route }): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string): Promise<Response> => {
      const u = String(url);
      urls.push(u);
      const route = u.endsWith('/graphql') ? routes.graphql : routes.rules;
      if (!route) throw new Error(`unrouted ${u}`);
      return new Response(route.body === undefined ? null : JSON.stringify(route.body), {
        status: route.status,
        headers: { 'content-type': 'application/json', ...(route.headers ?? {}) },
      });
    }),
  );
  return urls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the capability', () => {
  it('GitHub reads it; GitLab implements nothing of the kind', () => {
    expect(typeof github.readRequiredApprovals).toBe('function');
    expect(gitlab.readRequiredApprovals).toBeUndefined();
  });
});

describe('what each rule kind says', () => {
  it('a ruleset that requires approvals gives its number', async () => {
    stubHost({ rules: { status: 200, body: [PR_RULE(2)] }, graphql: PROTECTION(null) });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({ outcome: 'required', count: 2 });
  });

  it('classic branch protection that requires approvals gives its number', async () => {
    stubHost({ rules: { status: 200, body: [] }, graphql: PROTECTION(3) });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({ outcome: 'required', count: 3 });
  });

  it('when several rules apply, the highest number wins', async () => {
    stubHost({
      rules: { status: 200, body: [PR_RULE(1), { type: 'deletion' }, PR_RULE(4)] },
      graphql: PROTECTION(2),
    });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({ outcome: 'required', count: 4 });
    stubHost({ rules: { status: 200, body: [PR_RULE(1)] }, graphql: PROTECTION(5) });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({ outcome: 'required', count: 5 });
  });

  it('a branch that requires none reads as none — a rule that asks for 0 included', async () => {
    stubHost({ rules: { status: 200, body: [] }, graphql: PROTECTION(null) });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({ outcome: 'none' });
    stubHost({ rules: { status: 200, body: [PR_RULE(0)] }, graphql: PROTECTION(0) });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({ outcome: 'none' });
  });

  it('asks about the branch it was given, encoded, and shares one read for both calls', async () => {
    const urls = stubHost({ rules: { status: 200, body: [] }, graphql: PROTECTION(null) });
    await github.readRequiredApprovals!(INPUT);
    expect(urls).toEqual([
      'https://api.github.com/repos/acme/web/rules/branches/release%2F1.x',
      'https://api.github.com/graphql',
    ]);
  });
});

describe('a refusal is "unreadable", never "none"', () => {
  it('a permission refusal on the rules read', async () => {
    const urls = stubHost({ rules: { status: 403, body: { message: 'forbidden' } } });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({
      outcome: 'unreadable',
      reason: 'permission',
    });
    expect(urls).toHaveLength(1);
  });

  it('a branch or repository the host no longer has', async () => {
    stubHost({ rules: { status: 404 } });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({
      outcome: 'unreadable',
      reason: 'not_found',
    });
  });

  it('a protection read the App may not make, even when the rulesets answered', async () => {
    stubHost({
      rules: { status: 200, body: [PR_RULE(1)] },
      graphql: {
        status: 200,
        body: { errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }] },
      },
    });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({
      outcome: 'unreadable',
      reason: 'permission',
    });
  });

  it('a GraphQL NOT_FOUND and a missing repository both read as not found', async () => {
    stubHost({
      rules: { status: 200, body: [] },
      graphql: { status: 200, body: { errors: [{ type: 'NOT_FOUND' }] } },
    });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({
      outcome: 'unreadable',
      reason: 'not_found',
    });
    stubHost({
      rules: { status: 200, body: [] },
      graphql: { status: 200, body: { data: { repository: null } } },
    });
    expect(await github.readRequiredApprovals!(INPUT)).toEqual({
      outcome: 'unreadable',
      reason: 'not_found',
    });
  });

  it('a 401/403 on the GraphQL call', async () => {
    stubHost({ rules: { status: 200, body: [] }, graphql: { status: 403 } });
    expect(await github.readRequiredApprovals!(INPUT)).toMatchObject({
      outcome: 'unreadable',
      reason: 'permission',
    });
  });
});

describe('a non-answer throws, so the caller keeps what it knew', () => {
  it('a throttled rules read', async () => {
    stubHost({
      rules: {
        status: 403,
        body: { message: 'rate limit' },
        headers: { 'retry-after': '30', 'x-ratelimit-remaining': '0' },
      },
    });
    await expect(github.readRequiredApprovals!(INPUT)).rejects.toMatchObject({
      reason: 'rate_limited',
    });
  });

  it('a 5xx on either call', async () => {
    stubHost({ rules: { status: 502 } });
    await expect(github.readRequiredApprovals!(INPUT)).rejects.toBeInstanceOf(
      MergeChangeRequestError,
    );
    stubHost({ rules: { status: 200, body: [] }, graphql: { status: 500 } });
    await expect(github.readRequiredApprovals!(INPUT)).rejects.toMatchObject({
      reason: 'unexpected_status',
    });
  });

  it('a GraphQL RATE_LIMITED error', async () => {
    stubHost({
      rules: { status: 200, body: [] },
      graphql: { status: 200, body: { errors: [{ type: 'RATE_LIMITED' }] } },
    });
    await expect(github.readRequiredApprovals!(INPUT)).rejects.toMatchObject({
      reason: 'rate_limited',
    });
  });

  it('a host that cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNRESET');
      }),
    );
    await expect(github.readRequiredApprovals!(INPUT)).rejects.toMatchObject({
      reason: 'unreachable',
    });
  });
});
