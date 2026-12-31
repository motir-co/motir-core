import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { MotirAiConfigError, MotirAiUnauthorizedError } from '@/lib/ai/errors';
import { db } from '@/lib/db';
import * as forwardModule from '@/lib/jobs/codeGraphForward';
import type { CodeGraphForwardData } from '@/lib/jobs/types';
import {
  MAX_GITHUB_READS_PER_PASS,
  MAX_UNREPORTED_BRANCH_PAGES_PER_REPO,
  codeGraphBranchReconcileService,
} from '@/lib/services/codeGraphBranchReconcileService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { organizationIdOf } from '../helpers/organizationOf';

// THE CODE-GRAPH BRANCH RECONCILE (MOTIR-13543 · bug MOTIR-13537) on real Postgres.
// Stubbed above the code under test, as the open-report suite stubs them: `fetch`
// (motir-ai's relay and GitHub's two reads, routed by URL) and the App's token
// mint. `enqueueCodeGraphForward` is observed, so the exact events are read and
// nothing is sent. The retry policy's `sleep` resolves at once.

vi.mock('@/lib/github/appAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/appAuth')>()),
  mintInstallationToken: vi.fn(async () => ({
    token: 'ghs_secret_token',
    expiresAt: new Date(Date.now() + 3_600_000),
  })),
}));

vi.mock('@/lib/github/restRetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/restRetry')>()),
  sleep: vi.fn(async () => {}),
}));

const AI = 'https://ai.example.test';
const UPDATED = '2026-12-20T10:00:00Z';
const MERGED_AT = '2026-12-20T09:59:00Z';

type Page = { branches: string[]; nextCursor?: string | null };
type AiAnswer = Page[] | (() => Response);

/** What motir-ai's relay answers, by `owner/name`: pages by cursor, or a refusal. */
let relay: Record<string, AiAnswer>;
/** What GitHub lists for a head, by `owner/name#branch`; absent is an empty list. */
let pulls: Record<string, unknown[] | (() => Response)>;
/** What GitHub lists as a repository's open pull requests, by `owner/name`; absent is none. */
let openPulls: Record<string, unknown[] | ((page: number) => Response)>;
/** The status GitHub answers for a branch, by `owner/name#branch`; absent is 200. */
let branchStatus: Record<string, number>;
let aiRequests: { repoRef: string; cursor: string | null; limit: string | null }[];
let githubReads: string[];
/** The open-pull-request pages read, apart from the per-branch reads above. */
let openReads: string[];

let enqueue: MockInstance<typeof forwardModule.enqueueCodeGraphForward>;
let warn: MockInstance<typeof console.warn>;
let seq = 0;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (code: string, status: number, detail = `refused ${code}`) =>
  json({ type: `https://motir.co/errors/${code}`, title: code, status, code, detail }, status);

function answerRelay(url: URL): Response {
  const repoRef = url.searchParams.get('repoRef')!;
  const cursor = url.searchParams.get('cursor');
  aiRequests.push({ repoRef, cursor, limit: url.searchParams.get('limit') });
  const answer = relay[repoRef];
  if (answer === undefined) return problem('codegraph_repository_not_registered', 409);
  if (typeof answer === 'function') return answer();
  const index = cursor === null ? 0 : Number(cursor.replace('cursor-', ''));
  const page = answer[index]!;
  return json({
    branches: page.branches.map((ref) => ({ ref, lastPushedAt: '2026-12-01T00:00:00.000Z' })),
    nextCursor: page.nextCursor === undefined ? null : page.nextCursor,
  });
}

function answerGithub(url: URL): Response {
  const list = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(url.pathname);
  if (list && !url.searchParams.has('head')) {
    const page = Number(url.searchParams.get('page'));
    openReads.push(`${list[1]} ${page}`);
    const rows = openPulls[list[1]!] ?? [];
    return typeof rows === 'function' ? rows(page) : json(rows.slice((page - 1) * 100, page * 100));
  }
  if (list) {
    const branch = url.searchParams.get('head')!.replace(/^[^:]+:/, '');
    githubReads.push(`pulls ${list[1]}#${branch}`);
    const rows = pulls[`${list[1]}#${branch}`] ?? [];
    return typeof rows === 'function' ? rows() : json(rows);
  }
  const branch = /^\/repos\/([^/]+\/[^/]+)\/branches\/(.+)$/.exec(url.pathname)!;
  const key = `${branch[1]}#${decodeURIComponent(branch[2]!)}`;
  githubReads.push(`branch ${key}`);
  const status = branchStatus[key] ?? 200;
  return status === 200 ? json({ name: key }) : new Response('{"message":"x"}', { status });
}

async function workspace(): Promise<{ workspaceId: string; organizationId: string }> {
  seq += 1;
  const user = await usersService.createUser({
    email: `cgbr-${seq}@example.com`,
    password: 'hunter2hunter2',
    name: 'Owner',
  });
  const { workspace: ws } = await workspacesService.createWorkspace({
    name: `WS ${seq}`,
    ownerUserId: user.id,
  });
  return { workspaceId: ws.id, organizationId: await organizationIdOf(ws.id) };
}

/** One installation and its repository rows, mirrored as the install path writes them. */
async function connect(
  workspaceId: string,
  installationId: string,
  repos: {
    repoId: string;
    owner: string;
    name: string;
    archived?: boolean;
    provider?: string;
    organizationId?: string;
  }[],
): Promise<void> {
  const inst = await adminDb.githubInstallation.create({
    data: {
      installationId,
      workspaceId,
      accountLogin: repos[0]!.owner,
      accountType: 'Organization',
      provider: repos[0]!.provider ?? 'github',
    },
  });
  for (const r of repos) {
    await adminDb.githubRepo.create({
      data: {
        installationId: inst.id,
        workspaceId,
        organizationId: r.organizationId ?? (await organizationIdOf(workspaceId)),
        repoId: r.repoId,
        owner: r.owner,
        name: r.name,
        defaultBranch: 'main',
        archived: r.archived ?? false,
        provider: r.provider ?? 'github',
      },
    });
  }
}

function pull(
  number: number,
  over: Record<string, unknown> = {},
  head: { ref: string; repoId: number | null } = { ref: 'feature/a', repoId: 101 },
) {
  return {
    number,
    state: 'open',
    updated_at: UPDATED,
    merged_at: null,
    head: { ref: head.ref, repo: head.repoId === null ? null : { id: head.repoId } },
    ...over,
  };
}

const forwards = () => enqueue.mock.calls.map((c) => c[0] as CodeGraphForwardData);
/** The reconcile's own warnings (a throttled GitHub answer logs a line of its own). */
const reconcileWarnings = () =>
  warn.mock.calls.filter((c) => String(c[0]).startsWith('[code-graph-branch-reconcile]'));
const reconcile = codeGraphBranchReconcileService.reconcile;

/** One organisation with `acme/web` (GitHub id 101) connected. */
async function acme() {
  const a = await workspace();
  await connect(a.workspaceId, 'inst-a', [{ repoId: '101', owner: 'acme', name: 'web' }]);
  return a;
}

beforeEach(async () => {
  await adminDb.$executeRawUnsafe(
    'TRUNCATE TABLE "github_repo", "github_installation" RESTART IDENTITY CASCADE',
  );
  await truncateAuthTables();
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  relay = {};
  pulls = {};
  openPulls = {};
  branchStatus = {};
  aiRequests = [];
  githubReads = [];
  openReads = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input);
      return url.origin === AI ? answerRelay(url) : answerGithub(url);
    }),
  );
  enqueue = vi.spyOn(forwardModule, 'enqueueCodeGraphForward').mockResolvedValue(undefined);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { mintInstallationToken } = await import('@/lib/github/appAuth');
  vi.mocked(mintInstallationToken).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('what each listed branch enqueues', () => {
  it('(a) one open same-repository pull request: one open report with the host time', async () => {
    const a = await acme();
    relay['acme/web'] = [{ branches: ['feature/a'] }];
    pulls['acme/web#feature/a'] = [pull(7)];
    const report = await reconcile();
    expect(forwards()).toEqual([
      {
        kind: 'pull_request_state',
        coreOrganizationId: a.organizationId,
        repoRef: 'acme/web',
        ref: 'feature/a',
        pullRequestNumber: 7,
        state: 'open',
        reportedAt: UPDATED,
      },
    ]);
    expect(forwards()[0]).not.toHaveProperty('mergedAt');
    // A branch with a pull request is never asked about: one GitHub read.
    expect(githubReads).toEqual(['pulls acme/web#feature/a']);
    expect(report.repos).toEqual([
      {
        repoRef: 'acme/web',
        organizationId: a.organizationId,
        outcome: 'reconciled',
        pages: 1,
        listed: 1,
        truncated: false,
        forwarded: { open: 1, closed: 0, merged: 0, retire: 0 },
        leftAlone: 0,
        skippedForks: 0,
        skippedMalformed: 0,
        skippedDefaultBranch: 0,
        draftsReported: 0,
        draftsSkipped: 0,
      },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('(b) closed and merged pull requests: one forward each, with merged_at on the merged one', async () => {
    const a = await acme();
    relay['acme/web'] = [{ branches: ['feature/a'] }];
    pulls['acme/web#feature/a'] = [
      pull(7, { state: 'closed' }),
      pull(9, { state: 'closed', merged_at: MERGED_AT, updated_at: '2026-12-21T08:00:00Z' }),
    ];
    const report = await reconcile();
    const base = {
      kind: 'pull_request_state',
      coreOrganizationId: a.organizationId,
      repoRef: 'acme/web',
      ref: 'feature/a',
    };
    expect(forwards()).toEqual([
      { ...base, pullRequestNumber: 7, state: 'closed', reportedAt: UPDATED },
      {
        ...base,
        pullRequestNumber: 9,
        state: 'merged',
        mergedAt: MERGED_AT,
        reportedAt: '2026-12-21T08:00:00Z',
      },
    ]);
    expect(report.repos[0]!.forwarded).toEqual({ open: 0, closed: 1, merged: 1, retire: 0 });
  });

  it('(c) no pull request and the branch answers 404: one retire', async () => {
    const a = await acme();
    relay['acme/web'] = [{ branches: ['gone'] }];
    branchStatus['acme/web#gone'] = 404;
    const report = await reconcile();
    expect(forwards()).toEqual([
      { kind: 'retire', coreOrganizationId: a.organizationId, repoRef: 'acme/web', ref: 'gone' },
    ]);
    expect(githubReads).toEqual(['pulls acme/web#gone', 'branch acme/web#gone']);
    expect(report.repos[0]!.forwarded).toEqual({ open: 0, closed: 0, merged: 0, retire: 1 });
  });

  it('(d) no pull request and the branch answers 200: nothing', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['wip'] }];
    const report = await reconcile();
    expect(forwards()).toEqual([]);
    expect(report.repos[0]).toMatchObject({ outcome: 'reconciled', leftAlone: 1, listed: 1 });
    expect(report.totals).toMatchObject({ reconciled: 1, forwarded: 0, leftAlone: 1 });
  });

  it('(e) only fork-headed pull requests on a live branch: nothing, and the fork is never forwarded', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['feature/a', 'feature/b'] }];
    pulls['acme/web#feature/a'] = [pull(3, {}, { ref: 'feature/a', repoId: 999 })];
    pulls['acme/web#feature/b'] = [
      pull(4, { state: 'closed', merged_at: MERGED_AT }, { ref: 'feature/b', repoId: null }),
    ];
    const report = await reconcile();
    expect(forwards()).toEqual([]);
    expect(report.repos[0]).toMatchObject({ skippedForks: 2, leftAlone: 2 });
  });

  it('a mixed head forwards its open pull request only, never the ended one beside it', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['feature/a'] }];
    // The ended one is listed FIRST: forwarded, it could reach the code graph before
    // the open report and retire a branch whose pull request is open.
    pulls['acme/web#feature/a'] = [
      pull(5, { state: 'closed', merged_at: MERGED_AT }),
      pull(11),
      pull(12),
      pull(6, {}, { ref: 'feature/a', repoId: 999 }),
    ];
    const report = await reconcile();
    expect(
      forwards().map((f) => [
        f.kind === 'pull_request_state' && f.pullRequestNumber,
        f.kind === 'pull_request_state' && f.state,
      ]),
    ).toEqual([
      [11, 'open'],
      [12, 'open'],
    ]);
    expect(report.repos[0]).toMatchObject({
      forwarded: { open: 2, closed: 0, merged: 0, retire: 0 },
      leftAlone: 0,
    });
  });

  it('a draft alone is forwarded with its flag, and never beside an open one that is ready (MOTIR-13718)', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['feature/a', 'feature/b'] }];
    pulls['acme/web#feature/a'] = [pull(5, { draft: true })];
    pulls['acme/web#feature/b'] = [
      pull(6, { draft: true }, { ref: 'feature/b', repoId: 101 }),
      pull(7, {}, { ref: 'feature/b', repoId: 101 }),
    ];
    const report = await reconcile();
    expect(forwards()).toEqual([
      expect.objectContaining({ pullRequestNumber: 5, state: 'open', draft: true }),
      expect.objectContaining({ pullRequestNumber: 7, state: 'open' }),
    ]);
    expect(forwards()[1]).not.toHaveProperty('draft');
    expect(report.repos[0]).toMatchObject({ forwarded: { open: 2 }, leftAlone: 0 });
  });

  it('ended pull requests beside an unreadable row, or on a full page, are not forwarded', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['feature/a', 'busy'] }];
    pulls['acme/web#feature/a'] = [
      pull(5, { state: 'closed', merged_at: MERGED_AT }),
      pull(9, { draft: true }),
      pull(8, { state: 'locked' }),
    ];
    pulls['acme/web#busy'] = Array.from({ length: 100 }, (_, i) =>
      pull(i + 1, { state: 'closed' }, { ref: 'busy', repoId: 101 }),
    );
    const report = await reconcile();
    expect(forwards()).toEqual([]);
    expect(githubReads).toEqual(['pulls acme/web#feature/a', 'pulls acme/web#busy']);
    expect(report.repos[0]).toMatchObject({ skippedMalformed: 1, leftAlone: 2 });
  });

  it('an open pull request on a full page is still forwarded', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['busy'] }];
    pulls['acme/web#busy'] = Array.from({ length: 100 }, (_, i) =>
      pull(i + 1, i === 99 ? {} : { state: 'closed' }, { ref: 'busy', repoId: 101 }),
    );
    await reconcile();
    expect(forwards()).toEqual([
      expect.objectContaining({
        kind: 'pull_request_state',
        pullRequestNumber: 100,
        state: 'open',
      }),
    ]);
  });

  it('a head with an unreadable row and no readable pull request is left alone, never retired', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['feature/a', 'busy'] }];
    pulls['acme/web#feature/a'] = [pull(8, { state: 'locked' })];
    pulls['acme/web#busy'] = Array.from({ length: 100 }, (_, i) =>
      pull(i + 1, {}, { ref: 'busy', repoId: 999 }),
    );
    branchStatus['acme/web#feature/a'] = 404;
    branchStatus['acme/web#busy'] = 404;
    const report = await reconcile();
    expect(forwards()).toEqual([]);
    expect(githubReads).toEqual(['pulls acme/web#feature/a', 'pulls acme/web#busy']);
    expect(report.repos[0]).toMatchObject({ skippedMalformed: 1, skippedForks: 100, leftAlone: 2 });
  });

  it('a listed default branch is counted and costs no read of its own', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['main'] }];
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({ skippedDefaultBranch: 1, listed: 1, leftAlone: 0 });
    expect(githubReads).toEqual([]);
  });
});

/** `n` pull requests on heads of their own, with ids from `from`. */
const heads = (n: number, from = 1, over: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) =>
    pull(from + i, over, { ref: `head-${from + i}`, repoId: 101 }),
  );

describe('open drafts are reported again, though no list names their branch (MOTIR-13832)', () => {
  it('a draft is forwarded with its flag and the host time; a ready one, a fork and the default branch are not', async () => {
    const a = await acme();
    relay['acme/web'] = [{ branches: [] }];
    openPulls['acme/web'] = [
      pull(252, { draft: true }, { ref: 'claude/draft', repoId: 101 }),
      pull(253, {}, { ref: 'ready', repoId: 101 }),
      pull(254, { draft: true }, { ref: 'theirs', repoId: 999 }),
      pull(255, { draft: true }, { ref: 'main', repoId: 101 }),
    ];
    const report = await reconcile();
    expect(forwards()).toEqual([
      {
        kind: 'pull_request_state',
        coreOrganizationId: a.organizationId,
        repoRef: 'acme/web',
        ref: 'claude/draft',
        pullRequestNumber: 252,
        state: 'open',
        draft: true,
        reportedAt: UPDATED,
      },
    ]);
    expect(openReads).toEqual(['acme/web 1']);
    expect(githubReads).toEqual([]);
    expect(report.repos[0]).toMatchObject({
      outcome: 'reconciled',
      truncated: false,
      forwarded: { open: 1, closed: 0, merged: 0, retire: 0 },
      draftsReported: 1,
      draftsSkipped: 0,
    });
    expect(report.totals).toMatchObject({ forwarded: 1, draftsReported: 1, draftsSkipped: 0 });
  });

  it('a draft whose head has a ready pull request on a later page is skipped', async () => {
    await acme();
    relay['acme/web'] = [{ branches: [] }];
    openPulls['acme/web'] = [
      pull(1, { draft: true }, { ref: 'shared', repoId: 101 }),
      pull(2, { draft: true }, { ref: 'alone', repoId: 101 }),
      ...heads(98, 3),
      pull(101, {}, { ref: 'shared', repoId: 101 }),
    ];
    const report = await reconcile();
    expect(openReads).toEqual(['acme/web 1', 'acme/web 2']);
    expect(forwards().map((f) => f.ref)).toEqual(['alone']);
    expect(report.repos[0]).toMatchObject({ draftsReported: 1, draftsSkipped: 1 });
  });

  it('no draft is reported beside a row that cannot be read', async () => {
    await acme();
    relay['acme/web'] = [{ branches: [] }];
    openPulls['acme/web'] = [
      pull(1, { draft: true }, { ref: 'shared', repoId: 101 }),
      pull(2, { updated_at: 'never' }, { ref: 'shared', repoId: 101 }),
    ];
    const report = await reconcile();
    expect(forwards()).toEqual([]);
    expect(report.repos[0]).toMatchObject({ draftsReported: 0, draftsSkipped: 1 });
  });

  it('a branch the list named is decided once, by its own read', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['feature/a', 'busy'] }];
    pulls['acme/web#feature/a'] = [pull(5, { draft: true })];
    // Its own read was cut short, so the walk of the open ones is what settles it.
    pulls['acme/web#busy'] = Array.from({ length: 100 }, (_, i) =>
      pull(i + 10, i === 0 ? { draft: true } : { state: 'closed' }, { ref: 'busy', repoId: 101 }),
    );
    openPulls['acme/web'] = [
      pull(5, { draft: true }),
      pull(10, { draft: true }, { ref: 'busy', repoId: 101 }),
    ];
    const report = await reconcile();
    expect(forwards().map((f) => f.ref)).toEqual(['feature/a', 'busy']);
    expect(report.repos[0]).toMatchObject({ forwarded: { open: 2 }, draftsReported: 1 });
  });

  it('a page that cannot be read is github_unavailable, and forwards nothing decided before it', async () => {
    await acme();
    relay['acme/web'] = [{ branches: ['gone'] }];
    branchStatus['acme/web#gone'] = 404;
    openPulls['acme/web'] = (page) =>
      page === 1
        ? json(heads(100, 1, { draft: true }))
        : new Response('{"message":"x"}', { status: 404 });
    const report = await reconcile();
    expect(forwards()).toEqual([]);
    expect(report.repos[0]).toMatchObject({
      outcome: 'github_unavailable',
      error: 'Could not read acme/web open pull requests (404): not retryable',
      forwarded: { open: 0, closed: 0, merged: 0, retire: 0 },
    });
  });

  it('a walk the pass budget cannot finish, or start, reports no draft and says it was truncated', async () => {
    const a = await workspace();
    await connect(a.workspaceId, 'inst-a', [
      { repoId: '101', owner: 'acme', name: 'a-big' },
      { repoId: '102', owner: 'acme', name: 'b-next' },
    ]);
    // Leaves one read for the walk, which needs two.
    const names = Array.from({ length: MAX_GITHUB_READS_PER_PASS - 1 }, (_, i) => `pr-${i}`);
    relay['acme/a-big'] = [{ branches: names }];
    for (const ref of names) pulls[`acme/a-big#${ref}`] = [pull(1, {}, { ref, repoId: 101 })];
    openPulls['acme/a-big'] = heads(101, 1, { draft: true });
    const cut = await reconcile();
    expect(openReads).toEqual(['acme/a-big 1']);
    expect(cut.repos[0]).toMatchObject({
      outcome: 'reconciled',
      truncated: true,
      draftsReported: 0,
      draftsSkipped: 100,
    });

    // Every read is spent on the listed branches: the walk never starts.
    openReads = [];
    relay['acme/a-big'] = [{ branches: [...names, 'one-more'] }];
    pulls['acme/a-big#one-more'] = [pull(1, {}, { ref: 'one-more', repoId: 101 })];
    const none = await reconcile();
    expect(openReads).toEqual([]);
    expect(none.repos[0]).toMatchObject({
      outcome: 'reconciled',
      truncated: true,
      forwarded: { open: MAX_GITHUB_READS_PER_PASS },
      draftsSkipped: 0,
    });
  });

  it('a repository the code graph does not hold, or whose list cannot be asked for, is not walked', async () => {
    const a = await workspace();
    await connect(a.workspaceId, 'inst-a', [
      { repoId: '101', owner: 'acme', name: 'web' },
      { repoId: '102', owner: 'acme', name: 'old' },
    ]);
    relay['acme/old'] = () => problem('codegraph_route_not_available', 404);
    openPulls['acme/web'] = heads(1, 1, { draft: true });
    openPulls['acme/old'] = heads(1, 1, { draft: true });
    await reconcile();
    expect(openReads).toEqual([]);
    expect(forwards()).toEqual([]);
  });
});

describe('repositories in scope', () => {
  it('skips archived and non-GitHub rows and lists both; reads one repository once per organisation', async () => {
    const a = await workspace();
    const b = await workspace();
    await connect(a.workspaceId, 'inst-a', [
      { repoId: '101', owner: 'acme', name: 'web' },
      { repoId: '102', owner: 'acme', name: 'shelved', archived: true },
    ]);
    await connect(a.workspaceId, 'gl-1', [
      { repoId: '303', owner: 'acme', name: 'gitlab-proj', provider: 'gitlab' },
    ]);
    // The same organisation's second workspace connected the same repository.
    await connect(b.workspaceId, 'inst-b', [
      { repoId: '101', owner: 'acme', name: 'web', organizationId: a.organizationId },
    ]);
    relay['acme/web'] = [{ branches: [] }];
    relay['acme/shelved'] = [{ branches: ['x'] }];
    const report = await reconcile();
    expect(report.repos.map((r) => r.repoRef)).toEqual(['acme/web']);
    expect(report.skippedArchived).toEqual(['acme/shelved']);
    expect(report.skippedNonGithub).toEqual(['acme/gitlab-proj']);
    expect(aiRequests.map((r) => r.repoRef)).toEqual(['acme/web']);
    expect(report.totals).toMatchObject({ repos: 1, reconciled: 1, listed: 0 });
  });

  it('narrows to one workspace, and to one repository case-insensitively', async () => {
    const a = await acme();
    const b = await workspace();
    await connect(b.workspaceId, 'inst-b', [{ repoId: '202', owner: 'beta', name: 'api' }]);
    relay['acme/web'] = [{ branches: [] }];
    relay['beta/api'] = [{ branches: [] }];
    expect((await reconcile({ workspaceId: a.workspaceId })).repos.map((r) => r.repoRef)).toEqual([
      'acme/web',
    ]);
    expect((await reconcile({ repoRef: 'BETA/API' })).repos.map((r) => r.repoRef)).toEqual([
      'beta/api',
    ]);
  });
});

describe('paging and bounds', () => {
  it('follows nextCursor to the end, passing each cursor back unchanged and sending no limit', async () => {
    await acme();
    relay['acme/web'] = [
      { branches: ['a'], nextCursor: 'cursor-1' },
      { branches: ['b'], nextCursor: 'cursor-2' },
      { branches: ['c'] },
    ];
    for (const b of ['a', 'b', 'c']) branchStatus[`acme/web#${b}`] = 404;
    const report = await reconcile();
    expect(aiRequests).toEqual([
      { repoRef: 'acme/web', cursor: null, limit: null },
      { repoRef: 'acme/web', cursor: 'cursor-1', limit: null },
      { repoRef: 'acme/web', cursor: 'cursor-2', limit: null },
    ]);
    expect(report.repos[0]).toMatchObject({ pages: 3, listed: 3, truncated: false });
    expect(forwards().map((f) => f.ref)).toEqual(['a', 'b', 'c']);
  });

  it('reads at most the page bound of one repository, reports it truncated and forwards what it decided', async () => {
    await acme();
    relay['acme/web'] = Array.from(
      { length: MAX_UNREPORTED_BRANCH_PAGES_PER_REPO + 2 },
      (_, i) => ({
        branches: [`b${i}`],
        nextCursor: `cursor-${i + 1}`,
      }),
    );
    for (let i = 0; i < 12; i += 1) branchStatus[`acme/web#b${i}`] = 404;
    const report = await reconcile();
    expect(aiRequests).toHaveLength(MAX_UNREPORTED_BRANCH_PAGES_PER_REPO);
    expect(report.repos[0]).toMatchObject({
      outcome: 'reconciled',
      pages: MAX_UNREPORTED_BRANCH_PAGES_PER_REPO,
      truncated: true,
    });
    expect(forwards()).toHaveLength(MAX_UNREPORTED_BRANCH_PAGES_PER_REPO);
    expect(report.totals.truncated).toBe(1);
  });

  it('makes no GitHub read past the pass budget and reports every unfinished repository truncated', async () => {
    const a = await workspace();
    await connect(a.workspaceId, 'inst-a', [
      { repoId: '101', owner: 'acme', name: 'a-big' },
      { repoId: '102', owner: 'acme', name: 'b-next' },
      { repoId: '103', owner: 'acme', name: 'c-last' },
    ]);
    // Every branch is gone with no pull request: two reads each. One more read is
    // `a-big`'s open pull requests, and one is `b-next`'s ready head `ok`.
    const half = MAX_GITHUB_READS_PER_PASS / 2;
    const names = Array.from({ length: half - 2 }, (_, i) => `gone-${i}`);
    relay['acme/a-big'] = [{ branches: names }];
    relay['acme/b-next'] = [{ branches: ['ok', 'x', 'y', 'z'] }];
    pulls['acme/b-next#ok'] = [pull(1, {}, { ref: 'ok', repoId: 102 })];
    relay['acme/c-last'] = [{ branches: ['w'] }];
    for (const ref of names) branchStatus[`acme/a-big#${ref}`] = 404;
    branchStatus['acme/b-next#x'] = 404;

    const report = await reconcile();
    expect(githubReads.length + openReads.length).toBe(MAX_GITHUB_READS_PER_PASS);
    expect(openReads).toEqual(['acme/a-big 1']);
    const [big, next, last] = report.repos;
    expect(big).toMatchObject({ truncated: false, forwarded: { retire: half - 2 } });
    // `x` took the last two reads and is forwarded; `y` could not be read.
    expect(next).toMatchObject({
      outcome: 'reconciled',
      truncated: true,
      listed: 4,
      forwarded: { open: 1, retire: 1 },
    });
    // Nothing is read for a repository reached after the budget is spent.
    expect(last).toMatchObject({ outcome: 'reconciled', truncated: true, pages: 0, listed: 0 });
    expect(aiRequests.map((r) => r.repoRef)).toEqual(['acme/a-big', 'acme/b-next']);
    expect(report.totals).toMatchObject({ truncated: 2, forwarded: half });
  });

  it('a branch whose second read the budget cannot pay is not decided', async () => {
    const a = await workspace();
    await connect(a.workspaceId, 'inst-a', [
      { repoId: '101', owner: 'acme', name: 'a-big' },
      { repoId: '102', owner: 'acme', name: 'b-next' },
    ]);
    // Two reads short of the budget, each a head with an open pull request; the
    // repository's open pull requests take one of the two.
    const names = Array.from({ length: MAX_GITHUB_READS_PER_PASS - 2 }, (_, i) => `pr-${i}`);
    relay['acme/a-big'] = [{ branches: names }];
    for (const ref of names) {
      pulls[`acme/a-big#${ref}`] = [pull(1, {}, { ref, repoId: 101 })];
    }
    relay['acme/b-next'] = [{ branches: ['gone'] }];
    branchStatus['acme/b-next#gone'] = 404;
    const report = await reconcile();
    expect(githubReads.length + openReads.length).toBe(MAX_GITHUB_READS_PER_PASS);
    expect(githubReads.at(-1)).toBe('pulls acme/b-next#gone');
    expect(report.repos[1]).toMatchObject({
      truncated: true,
      forwarded: { open: 0, closed: 0, merged: 0, retire: 0 },
    });
    expect(forwards().some((f) => f.kind === 'retire')).toBe(false);
  });
});

describe('each repository ends with its own outcome, and the pass moves on', () => {
  /** `acme/a-first` gets the failing answer; `acme/b-fine` must still be reconciled. */
  async function twoRepos() {
    const a = await workspace();
    await connect(a.workspaceId, 'inst-a', [
      { repoId: '101', owner: 'acme', name: 'a-first' },
      { repoId: '102', owner: 'acme', name: 'b-fine' },
    ]);
    relay['acme/b-fine'] = [{ branches: ['gone'] }];
    branchStatus['acme/b-fine#gone'] = 404;
    return a;
  }

  function expectMovedOn(outcome: string, error: string | RegExp | null) {
    expect(forwards().map((f) => f.repoRef)).toEqual(['acme/b-fine']);
    expect(reconcileWarnings()).toEqual([
      [
        '[code-graph-branch-reconcile] repository not reconciled',
        {
          repoRef: 'acme/a-first',
          outcome,
          error: error === null ? null : expect.stringMatching(error),
        },
      ],
    ]);
  }

  it('not registered: no token, no GitHub read, nothing forwarded', async () => {
    await twoRepos();
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({ outcome: 'not_registered', pages: 0 });
    expect(report.repos[1]).toMatchObject({ outcome: 'reconciled' });
    expect(githubReads).toEqual(['pulls acme/b-fine#gone', 'branch acme/b-fine#gone']);
    const { mintInstallationToken } = await import('@/lib/github/appAuth');
    expect(mintInstallationToken).toHaveBeenCalledTimes(1);
    expectMovedOn('not_registered', /refused codegraph_repository_not_registered/);
    expect(report.totals).toMatchObject({ repos: 2, reconciled: 1, notRegistered: 1 });
  });

  it.each([
    [
      'a bare 404 from a motir-ai without the relay',
      () => new Response('404 Not Found', { status: 404 }),
    ],
    ['codegraph_route_not_available', () => problem('codegraph_route_not_available', 409)],
    [
      'codegraph_route_not_available at another status',
      () => problem('codegraph_route_not_available', 500),
    ],
  ])('%s is not_available, distinct from an empty list', async (_name, answer) => {
    await twoRepos();
    relay['acme/a-first'] = answer;
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({ outcome: 'not_available', pages: 0, listed: 0 });
    expect(report.repos[0]).not.toHaveProperty('error');
    expectMovedOn('not_available', null);
    expect(report.totals.notAvailable).toBe(1);

    // An empty list is a different answer: reconciled, and not logged.
    warn.mockClear();
    relay['acme/a-first'] = [{ branches: [] }];
    const empty = await reconcile();
    expect(empty.repos[0]).toMatchObject({ outcome: 'reconciled', pages: 1, listed: 0 });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['a 503 codegraph_unavailable', () => problem('codegraph_unavailable', 503)],
    ['a 500 with no problem body', () => new Response('boom', { status: 500 })],
    [
      'a transport failure',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('%s is unavailable', async (_name, answer) => {
    await twoRepos();
    relay['acme/a-first'] = answer;
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({ outcome: 'unavailable' });
    expectMovedOn('unavailable', /./);
    expect(report.totals.unavailable).toBe(1);
  });

  it('a client timeout is unavailable', async () => {
    await twoRepos();
    relay['acme/a-first'] = () => {
      const err = new Error('This operation was aborted');
      err.name = 'AbortError';
      throw err;
    };
    const { MotirAiTimeoutError } = await import('@/lib/ai/errors');
    const client = await import('@/lib/ai/motirAiClient');
    const real = client.listCodeGraphUnreportedBranches;
    vi.spyOn(client, 'listCodeGraphUnreportedBranches').mockImplementation(async (input) => {
      if (input.repoRef === 'acme/a-first') throw new MotirAiTimeoutError(30_000);
      return real(input);
    });
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({ outcome: 'unavailable' });
    expect(report.repos[1]).toMatchObject({ outcome: 'reconciled' });
  });

  it('an outage on a later page forwards nothing the earlier pages resolved', async () => {
    await twoRepos();
    let calls = 0;
    relay['acme/a-first'] = () => {
      calls += 1;
      return calls === 1
        ? json({
            branches: [{ ref: 'early-gone', lastPushedAt: '2026-12-01T00:00:00.000Z' }],
            nextCursor: 'cursor-1',
          })
        : problem('codegraph_unavailable', 503);
    };
    branchStatus['acme/a-first#early-gone'] = 404;
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({
      outcome: 'unavailable',
      pages: 1,
      listed: 1,
      forwarded: { open: 0, closed: 0, merged: 0, retire: 0 },
    });
    expectMovedOn('unavailable', /refused codegraph_unavailable/);
  });

  it.each([
    [
      'a 409 conflict for an erased organisation',
      () => problem('conflict', 409, 'org_erased: gone'),
    ],
    ['a 400 validation_error', () => problem('validation_error', 400, 'cursor must be …')],
  ])('%s is refused: no token, nothing forwarded', async (_name, answer) => {
    await twoRepos();
    relay['acme/a-first'] = answer;
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({ outcome: 'refused' });
    expect(githubReads.every((r) => r.includes('acme/b-fine'))).toBe(true);
    expectMovedOn('refused', /org_erased|cursor must be/);
    expect(report.totals.refused).toBe(1);
  });

  it('a token that cannot be minted is github_unavailable, and never names a token', async () => {
    await twoRepos();
    relay['acme/a-first'] = [{ branches: ['x'] }];
    const { mintInstallationToken } = await import('@/lib/github/appAuth');
    vi.mocked(mintInstallationToken)
      .mockRejectedValueOnce(new Error('installation suspended'))
      .mockRejectedValueOnce('nope');
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({
      outcome: 'github_unavailable',
      error: 'could not mint an installation token: installation suspended',
    });
    // The second repository's mint threw a non-Error this time.
    expect(report.repos[1]).toMatchObject({
      outcome: 'github_unavailable',
      error: 'could not mint an installation token: unknown error',
    });
    expect(githubReads).toEqual([]);
    expect(forwards()).toEqual([]);
    expect(report.totals.githubUnavailable).toBe(2);
  });

  it.each([
    ['a list read that answers 5xx', { list: () => new Response('down', { status: 502 }) }],
    [
      'a list read still throttled after the retry budget',
      { list: () => new Response('slow', { status: 429 }) },
    ],
    [
      'a list read still 403-throttled after the retry budget',
      { list: () => new Response('slow', { status: 403, headers: { 'retry-after': '1' } }) },
    ],
    [
      'a list read that cannot connect',
      {
        list: () => {
          throw new TypeError('fetch failed');
        },
      },
    ],
    ['a branch read that answers 5xx', { branch: 503 }],
  ])('%s is github_unavailable, and forwards nothing it resolved earlier', async (_name, fail) => {
    await twoRepos();
    relay['acme/a-first'] = [
      { branches: ['early-gone'], nextCursor: 'cursor-1' },
      { branches: ['bad'] },
    ];
    branchStatus['acme/a-first#early-gone'] = 404;
    if ('list' in fail) pulls['acme/a-first#bad'] = fail.list;
    else branchStatus['acme/a-first#bad'] = fail.branch;
    const report = await reconcile();
    expect(report.repos[0]).toMatchObject({
      outcome: 'github_unavailable',
      pages: 2,
      forwarded: { open: 0, closed: 0, merged: 0, retire: 0 },
    });
    expect(report.repos[0]!.error).toMatch(/^Could not read acme\/a-first branch state/);
    expect(report.repos[0]!.error).not.toContain('ghs_secret_token');
    expectMovedOn('github_unavailable', /Could not read acme\/a-first/);
  });
});

describe('what is wrong for every repository at once fails the pass', () => {
  it('an unauthorised motir-ai client throws instead of recording each repository unavailable', async () => {
    await acme();
    relay['acme/web'] = () => problem('service_unauthorized', 401);
    await expect(reconcile()).rejects.toBeInstanceOf(MotirAiUnauthorizedError);
    expect(forwards()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a partly configured motir-ai client throws', async () => {
    await acme();
    vi.stubEnv('MOTIR_AI_URL', '');
    await expect(reconcile()).rejects.toBeInstanceOf(MotirAiConfigError);
    vi.stubEnv('MOTIR_AI_URL', AI);
    vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', '');
    await expect(reconcile()).rejects.toBeInstanceOf(MotirAiConfigError);
  });

  it('a deployment with no motir-ai at all reconciles nothing and is not a failure', async () => {
    await acme();
    vi.stubEnv('MOTIR_AI_URL', '');
    vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', '');
    const report = await reconcile();
    expect(report).toEqual({
      repos: [],
      skippedArchived: [],
      skippedNonGithub: [],
      totals: expect.objectContaining({ repos: 0, forwarded: 0 }),
    });
    expect(aiRequests).toEqual([]);
    expect(githubReads).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
