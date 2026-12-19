import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendEventMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: sendEventMock }));

import { db } from '@/lib/db';
import { getGitProvider } from '@/lib/git';
import { MergeChangeRequestError } from '@/lib/git/errors';
import type { GitProvider } from '@/lib/git/provider';
import { githubBranchApprovalsRefresh } from '@/lib/jobs/definitions/githubBranchApprovalsRefresh';
import { PULL_REQUEST_RECONCILE_CRON } from '@/lib/jobs/definitions/pullRequestReconcile';
import { jobServices } from '@/lib/jobs/services';
import {
  BRANCH_APPROVAL_FRESHNESS_BOUND_MS,
  BRANCH_APPROVAL_SWEEP_INTERVAL_MS,
  BRANCH_APPROVAL_TTL_MS,
  approvalOccasion,
  githubBranchApprovalService,
  toRequiredApprovalsDto,
} from '@/lib/services/githubBranchApprovalService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { workItemsService } from '@/lib/services/workItemsService';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// HOW MANY APPROVALS GITHUB REQUIRES INTO A BRANCH (MOTIR-13012), against a REAL
// Postgres. The host is the seam's `readRequiredApprovals`, stubbed per case — the one
// thing that leaves the process (the real calls are `tests/git/readRequiredApprovals`'s).

const github = getGitProvider('github') as Required<GitProvider>;
const T0 = new Date('2026-12-18T12:00:00Z');
const minutesAfter = (m: number) => new Date(T0.getTime() + m * 60_000);

let fx: WorkItemFixture;

beforeEach(async () => {
  await truncateAuthTables();
  sendEventMock.mockReset();
  sendEventMock.mockResolvedValue(undefined);
  fx = await makeWorkItemFixture();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** A card delivered by open pull requests `numbers` into the given branches. */
async function delivered(targets: Array<{ number: number; base: string | null }>) {
  const item = await workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'task', title: 'Count approvals' },
    fx.ctx,
  );
  const installation = await adminDb.githubInstallation.create({
    data: {
      workspaceId: fx.workspaceId,
      installationId: 'inst-13012',
      accountLogin: 'acme',
      accountType: 'Organization',
      provider: 'github',
    },
  });
  const repo = await adminDb.githubRepo.create({
    data: {
      workspaceId: fx.workspaceId,
      organizationId: fx.workspace.organizationId,
      installationId: installation.id,
      repoId: 'repo-13012',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      provider: 'github',
    },
  });
  const prs: Record<number, string> = {};
  for (const t of targets) {
    const pr = await adminDb.githubPullRequest.create({
      data: {
        repoId: repo.id,
        number: t.number,
        title: `Change #${t.number}`,
        state: 'open',
        headRef: `feat/${t.number}`,
        baseRef: t.base,
        provider: 'github',
      },
    });
    await adminDb.workItemDelivery.create({
      data: {
        workspaceId: fx.workspaceId,
        workItemId: item.id,
        githubPullRequestId: pr.id,
        repoId: repo.id,
      },
    });
    prs[t.number] = pr.id;
  }
  return { item, repo, installation, prs };
}

const stubRead = (answer: Awaited<ReturnType<typeof github.readRequiredApprovals>>) =>
  vi.spyOn(github, 'readRequiredApprovals').mockResolvedValue(answer);

const ruleRow = (repoId: string, branch: string) =>
  adminDb.githubBranchApprovalRule.findUnique({ where: { repoId_branch: { repoId, branch } } });

/** The `refresh.requested` events sent so far (other code sends its own). */
const refreshAsks = () =>
  sendEventMock.mock.calls
    .map((c) => c as unknown as [string, Record<string, unknown>])
    .filter(([name]) => name === 'github-branch-approvals/refresh.requested');

const approvalsOf = async (itemId: string) =>
  (await workItemsService.listLinkedPullRequests(itemId, fx.ctx)).map((p) => ({
    number: p.number,
    requiredApprovals: p.requiredApprovals,
  }));

describe('what Motir stores for a branch', () => {
  it('a ruleset or protection that requires approvals is stored as that number', async () => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    const read = stubRead({ outcome: 'required', count: 2 });
    const outcome = await githubBranchApprovalService.refreshBranch(
      { workspaceId: fx.workspaceId, repoId: repo.id, branch: 'main' },
      T0,
    );
    expect(outcome).toBe('refreshed');
    expect(read).toHaveBeenCalledWith({
      installationId: 'inst-13012',
      owner: 'acme',
      name: 'app',
      branch: 'main',
    });
    expect(await ruleRow(repo.id, 'main')).toMatchObject({ state: 'required', requiredCount: 2 });
  });

  it('"none required" and "could not be read" are different stored facts', async () => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    const ws = { workspaceId: fx.workspaceId, repoId: repo.id };
    stubRead({ outcome: 'none' });
    await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'main' }, T0);
    stubRead({ outcome: 'unreadable', reason: 'permission' });
    await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'dev' }, T0);
    expect(await ruleRow(repo.id, 'main')).toMatchObject({ state: 'none', requiredCount: null });
    expect(await ruleRow(repo.id, 'dev')).toMatchObject({
      state: 'unreadable',
      requiredCount: null,
    });
  });

  it('a later answer replaces the earlier one (the setting changed on GitHub)', async () => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    const ws = { workspaceId: fx.workspaceId, repoId: repo.id, branch: 'main' };
    stubRead({ outcome: 'required', count: 2 });
    await githubBranchApprovalService.refreshBranch(ws, T0);
    stubRead({ outcome: 'none' });
    await githubBranchApprovalService.refreshBranch(ws, minutesAfter(30));
    expect(await ruleRow(repo.id, 'main')).toMatchObject({ state: 'none', requiredCount: null });
  });

  it.each([
    ['a throttle', new MergeChangeRequestError('github', 'rate_limited', { status: 403 })],
    ['a timeout', new MergeChangeRequestError('github', 'timeout')],
    ['an unreachable host', new MergeChangeRequestError('github', 'unreachable')],
    ['a failed token mint', new Error('mint failed')],
  ])('%s keeps the number already known and never throws', async (_name, failure) => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    const ws = { workspaceId: fx.workspaceId, repoId: repo.id, branch: 'main' };
    stubRead({ outcome: 'required', count: 3 });
    await githubBranchApprovalService.refreshBranch(ws, T0);
    vi.spyOn(github, 'readRequiredApprovals').mockRejectedValue(failure);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const outcome = await githubBranchApprovalService.refreshBranch(ws, minutesAfter(20));
    expect(outcome).toBe('kept');
    const row = await ruleRow(repo.id, 'main');
    expect(row).toMatchObject({ state: 'required', requiredCount: 3 });
    expect(row!.readAt).toEqual(T0);
    expect(row!.attemptedAt).toEqual(minutesAfter(20));
  });

  it('a failure with nothing known records an unreadable row, so the branch is not re-asked until stale', async () => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    vi.spyOn(github, 'readRequiredApprovals').mockRejectedValue(
      new MergeChangeRequestError('github', 'timeout'),
    );
    const outcome = await githubBranchApprovalService.refreshBranch(
      { workspaceId: fx.workspaceId, repoId: repo.id, branch: 'main' },
      T0,
    );
    expect(outcome).toBe('kept');
    expect(await ruleRow(repo.id, 'main')).toMatchObject({
      state: 'unreadable',
      requiredCount: null,
      attemptedAt: T0,
    });
    const read = vi.spyOn(github, 'readRequiredApprovals');
    read.mockClear();
    await githubBranchApprovalService.refreshStale({ now: minutesAfter(5) });
    expect(read).not.toHaveBeenCalled();
  });

  it('skips a repository Motir no longer holds, and a provider that cannot read', async () => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    const ws = { workspaceId: fx.workspaceId, branch: 'main' };
    expect(await githubBranchApprovalService.refreshBranch({ ...ws, repoId: 'gone' }, T0)).toBe(
      'skipped',
    );
    const original = github.readRequiredApprovals;
    (github as Partial<GitProvider>).readRequiredApprovals = undefined;
    try {
      expect(await githubBranchApprovalService.refreshBranch({ ...ws, repoId: repo.id }, T0)).toBe(
        'skipped',
      );
    } finally {
      github.readRequiredApprovals = original;
    }
  });
});

describe('what a work item\u2019s pull requests carry', () => {
  it('is unknown before any read, and opening the card never asks the host', async () => {
    const { item } = await delivered([{ number: 1, base: 'main' }]);
    const read = stubRead({ outcome: 'required', count: 9 });
    expect(await approvalsOf(item.id)).toEqual([
      { number: 1, requiredApprovals: { state: 'unknown' } },
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it('carries each stored state, and a target change follows the pull request', async () => {
    const { item, repo, prs } = await delivered([
      { number: 1, base: 'main' },
      { number: 2, base: 'release' },
      { number: 3, base: 'dev' },
    ]);
    const ws = { workspaceId: fx.workspaceId, repoId: repo.id };
    stubRead({ outcome: 'required', count: 2 });
    await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'main' }, new Date());
    stubRead({ outcome: 'none' });
    await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'release' }, new Date());
    stubRead({ outcome: 'unreadable', reason: 'permission' });
    await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'dev' }, new Date());

    const byNumber = async () =>
      Object.fromEntries((await approvalsOf(item.id)).map((p) => [p.number, p.requiredApprovals]));
    expect(await byNumber()).toEqual({
      1: { state: 'required', count: 2 },
      2: { state: 'none' },
      3: { state: 'unreadable' },
    });

    // Pull request 1 is retargeted onto `release`: it now carries THAT branch's answer.
    await adminDb.githubPullRequest.update({
      where: { id: prs[1]! },
      data: { baseRef: 'release' },
    });
    expect((await byNumber())[1]).toEqual({ state: 'none' });
  });

  it('a row with no recorded target is unknown, never none', async () => {
    const { item } = await delivered([{ number: 1, base: null }]);
    expect(await approvalsOf(item.id)).toEqual([
      { number: 1, requiredApprovals: { state: 'unknown' } },
    ]);
    expect(refreshAsks()).toHaveLength(0);
  });

  it('asks for ONE read per branch however many pull requests target it', async () => {
    const { item, repo } = await delivered([
      { number: 1, base: 'main' },
      { number: 2, base: 'main' },
      { number: 3, base: 'main' },
      { number: 4, base: 'dev' },
    ]);
    await approvalsOf(item.id);
    expect(
      refreshAsks()
        .map(([, d]) => d['branch'])
        .sort(),
    ).toEqual(['dev', 'main']);
    expect(refreshAsks()[0]).toEqual([
      'github-branch-approvals/refresh.requested',
      expect.objectContaining({
        workspaceId: fx.workspaceId,
        repoId: repo.id,
        idempotencyKey: expect.stringContaining(`${repo.id}:`),
      }),
    ]);
  });

  it('asks for no read while the stored answer is fresh, and asks again once it is stale', async () => {
    const { item, repo } = await delivered([{ number: 1, base: 'main' }]);
    stubRead({ outcome: 'none' });
    await githubBranchApprovalService.refreshBranch(
      { workspaceId: fx.workspaceId, repoId: repo.id, branch: 'main' },
      new Date(),
    );
    await approvalsOf(item.id);
    expect(refreshAsks()).toHaveLength(0);

    await adminDb.githubBranchApprovalRule.updateMany({
      data: { attemptedAt: new Date(Date.now() - BRANCH_APPROVAL_TTL_MS - 1_000) },
    });
    await approvalsOf(item.id);
    expect(refreshAsks()).toHaveLength(1);
  });

  it('a pull request that is not open never asks for a read', async () => {
    const { item, prs } = await delivered([{ number: 1, base: 'main' }]);
    await adminDb.githubPullRequest.update({ where: { id: prs[1]! }, data: { state: 'closed' } });
    await approvalsOf(item.id);
    expect(refreshAsks()).toHaveLength(0);
  });

  it('GitHub or the queue being down never fails the card read', async () => {
    const { item } = await delivered([{ number: 1, base: 'main' }]);
    sendEventMock.mockRejectedValue(new Error('queue down'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await approvalsOf(item.id)).toEqual([
      { number: 1, requiredApprovals: { state: 'unknown' } },
    ]);
  });
});

describe('how a change on GitHub reaches Motir without anyone acting', () => {
  it('states and pins its bound: the TTL plus one tick of the reconcile cron', () => {
    expect(PULL_REQUEST_RECONCILE_CRON).toBe('*/5 * * * *');
    expect(BRANCH_APPROVAL_SWEEP_INTERVAL_MS).toBe(5 * 60_000);
    expect(BRANCH_APPROVAL_FRESHNESS_BOUND_MS).toBe(BRANCH_APPROVAL_TTL_MS + 5 * 60_000);
    expect(BRANCH_APPROVAL_FRESHNESS_BOUND_MS).toBeLessThanOrEqual(20 * 60_000);
  });

  it('the sweep re-reads a branch whose answer is stale, within the bound', async () => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    const ws = { workspaceId: fx.workspaceId, repoId: repo.id, branch: 'main' };
    stubRead({ outcome: 'required', count: 2 });
    await githubBranchApprovalService.refreshBranch(ws, T0);

    // The setting changes on GitHub at T0 + 1. The next tick before the TTL does nothing…
    const read = stubRead({ outcome: 'none' });
    read.mockClear();
    let swept = await githubBranchApprovalService.refreshStale({
      now: new Date(T0.getTime() + BRANCH_APPROVAL_TTL_MS - 1),
    });
    expect(swept).toEqual({ examined: 0, refreshed: 0, kept: 0, skipped: 0 });
    expect(read).not.toHaveBeenCalled();
    expect(await ruleRow(repo.id, 'main')).toMatchObject({ state: 'required' });

    // …and the first tick at or after the TTL — never later than TTL + one interval — reads.
    swept = await githubBranchApprovalService.refreshStale({
      now: new Date(T0.getTime() + BRANCH_APPROVAL_FRESHNESS_BOUND_MS),
    });
    expect(swept).toEqual({ examined: 1, refreshed: 1, kept: 0, skipped: 0 });
    expect(await ruleRow(repo.id, 'main')).toMatchObject({ state: 'none', requiredCount: null });
  });

  it('the sweep reads a branch nothing has read yet, once, for every pull request into it', async () => {
    await delivered([
      { number: 1, base: 'main' },
      { number: 2, base: 'main' },
    ]);
    const read = stubRead({ outcome: 'required', count: 1 });
    const swept = await githubBranchApprovalService.refreshStale({ now: T0 });
    expect(swept.refreshed).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('the sweep counts a failing host and keeps going', async () => {
    await delivered([
      { number: 1, base: 'main' },
      { number: 2, base: 'dev' },
    ]);
    vi.spyOn(github, 'readRequiredApprovals').mockRejectedValue(
      new MergeChangeRequestError('github', 'rate_limited', { status: 403 }),
    );
    expect(await githubBranchApprovalService.refreshStale({ now: T0 })).toEqual({
      examined: 2,
      refreshed: 0,
      kept: 2,
      skipped: 0,
    });
  });

  it('the sweep is bounded by its batch', async () => {
    await delivered([
      { number: 1, base: 'a' },
      { number: 2, base: 'b' },
      { number: 3, base: 'c' },
    ]);
    stubRead({ outcome: 'none' });
    const swept = await githubBranchApprovalService.refreshStale({ now: T0, batchSize: 2 });
    expect(swept.examined).toBe(2);
  });

  it('the sweep reaches branches beyond its first page of targets', async () => {
    // batchSize 1 pages 10 targets at a time: twelve branches only all get read if the
    // sweep walks past a page of fresh ones rather than re-reading the same first page.
    await delivered(Array.from({ length: 12 }, (_, i) => ({ number: i + 1, base: `b${i}` })));
    const read = stubRead({ outcome: 'none' });
    for (let i = 0; i < 12; i += 1) {
      await githubBranchApprovalService.refreshStale({ now: T0, batchSize: 1 });
    }
    expect(read).toHaveBeenCalledTimes(12);
  });

  it('the refresh job reads exactly the branch its event names', async () => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    stubRead({ outcome: 'required', count: 4 });
    const result = await githubBranchApprovalsRefresh.handler(
      {
        event: {
          data: {
            workspaceId: fx.workspaceId,
            repoId: repo.id,
            branch: 'main',
            idempotencyKey: 'k',
          },
        },
        step: { run: async (_id: string, fn: () => Promise<unknown>) => fn() },
      } as never,
      jobServices as never,
    );
    expect(result).toBe('refreshed');
    expect(await ruleRow(repo.id, 'main')).toMatchObject({ requiredCount: 4 });
  });

  it('a repository-wide re-read asks for every branch Motir holds an answer for', async () => {
    const { repo } = await delivered([{ number: 1, base: 'main' }]);
    const ws = { workspaceId: fx.workspaceId, repoId: repo.id };
    stubRead({ outcome: 'none' });
    await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'main' }, T0);
    await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'dev' }, T0);
    const n = await githubBranchApprovalService.requestRefreshForRepo(
      fx.workspaceId,
      repo.id,
      'setting-1',
    );
    expect(n).toBe(2);
    expect(refreshAsks()).toHaveLength(2);
  });

  describe('webhooks are the fast path', () => {
    const payload = (action: string, extra: Record<string, unknown> = {}) => ({
      action,
      installation: { id: 'inst-13012' },
      repository: { id: 'repo-13012', full_name: 'acme/app', owner: { login: 'acme' } },
      pull_request: {
        number: 1,
        base: { ref: 'main' },
        head: { ref: 'feat/1', sha: 'a'.repeat(40) },
      },
      ...extra,
    });
    const asked = () => refreshAsks().map(([, d]) => d);

    it('a pull request opened into a branch asks for that branch', async () => {
      await delivered([{ number: 1, base: 'main' }]);
      await githubWebhookService.handleEvent('pull_request', payload('opened'), 'dlv-1');
      expect(asked().filter((d) => d['branch'] === 'main')).toHaveLength(1);
      expect(asked()[0]).toMatchObject({
        idempotencyKey: expect.stringMatching(/:delivery-dlv-1$/),
      });
    });

    it('a pull request moved to another base asks for the new base', async () => {
      await delivered([{ number: 1, base: 'main' }]);
      const body = payload('edited', { changes: { base: { ref: { from: 'main' } } } });
      body.pull_request.base.ref = 'release';
      await githubWebhookService.handleEvent('pull_request', body, 'dlv-2');
      expect(asked().map((d) => d['branch'])).toContain('release');
    });

    it('an edit that did not move the base, and other actions, ask for nothing', async () => {
      await delivered([{ number: 1, base: 'main' }]);
      await githubWebhookService.handleEvent(
        'pull_request',
        payload('edited', { changes: {} }),
        'd',
      );
      await githubWebhookService.handleEvent('pull_request', payload('synchronize'), 'd');
      expect(asked()).toEqual([]);
    });

    it('a repository this Motir does not hold asks for nothing', async () => {
      await delivered([{ number: 1, base: 'main' }]);
      const body = payload('opened');
      body.repository.id = 'someone-else';
      await githubWebhookService.handleEvent('pull_request', body, 'dlv-3');
      expect(asked()).toEqual([]);
    });

    it.each(['repository_ruleset', 'branch_protection_rule'])(
      'a %s change re-reads every branch Motir holds',
      async (event) => {
        const { repo } = await delivered([{ number: 1, base: 'main' }]);
        const ws = { workspaceId: fx.workspaceId, repoId: repo.id };
        stubRead({ outcome: 'none' });
        await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'main' }, T0);
        await githubBranchApprovalService.refreshBranch({ ...ws, branch: 'dev' }, T0);
        const result = await githubWebhookService.handleEvent(
          event,
          {
            action: 'edited',
            installation: { id: 'inst-13012' },
            repository: { id: 'repo-13012' },
          },
          'dlv-4',
        );
        expect(result).toEqual({ event: 'ignored', reason: `approval_read_requested:${event}` });
        expect(
          asked()
            .map((d) => d['branch'])
            .sort(),
        ).toEqual(['dev', 'main']);
      },
    );

    it('a setting change in a repository Motir does not hold is ignored', async () => {
      const result = await githubWebhookService.handleEvent(
        'repository_ruleset',
        { installation: { id: 'nope' }, repository: { id: 'nope' } },
        'dlv-5',
      );
      expect(result).toEqual({ event: 'ignored', reason: 'unknown_repository:repository_ruleset' });
    });
  });
});

describe('small pure pieces', () => {
  it('maps a stored row to its DTO, and nothing to "unknown"', () => {
    expect(toRequiredApprovalsDto(undefined)).toEqual({ state: 'unknown' });
    expect(toRequiredApprovalsDto({ state: 'required', requiredCount: 2 })).toEqual({
      state: 'required',
      count: 2,
    });
    expect(toRequiredApprovalsDto({ state: 'required', requiredCount: null })).toEqual({
      state: 'unknown',
    });
    expect(toRequiredApprovalsDto({ state: 'none', requiredCount: null })).toEqual({
      state: 'none',
    });
    expect(toRequiredApprovalsDto({ state: 'unreadable', requiredCount: null })).toEqual({
      state: 'unreadable',
    });
  });

  it('buckets the page-read occasion by sweep interval', () => {
    expect(approvalOccasion(T0)).toBe(approvalOccasion(new Date(T0.getTime() + 60_000)));
    expect(approvalOccasion(T0)).not.toBe(approvalOccasion(minutesAfter(5)));
  });
});
