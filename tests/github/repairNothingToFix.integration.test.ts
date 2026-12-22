import { DECIDED_WITHOUT_A_READER } from '@/lib/approvalGates/stamp';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
vi.mock('@/lib/jobs/sendEvent', () => ({
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    sent.push({ name, data });
  },
}));

// A real mint needs an App private key — stubbed ABOVE the code under test, as
// `pullRequestReconcile.test.ts` does. Everything from the services down is real.
vi.mock('@/lib/github/appAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/appAuth')>()),
  mintInstallationToken: vi.fn(async () => ({
    token: 'ghs_test',
    expiresAt: new Date(Date.now() + 3_600_000),
  })),
}));

import { db } from '@/lib/db';
import { getGitProvider } from '@/lib/git';
import type { GitProvider } from '@/lib/git/provider';
import type { MergeChangeRequestResult } from '@/lib/git/types';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { homeService } from '@/lib/services/homeService';
import { RepairNothingToFixRefusedError } from '@/lib/dispatchRuns/errors';
import { pullRequestMergeService } from '@/lib/services/pullRequestMergeService';
import { workItemRepairService } from '@/lib/services/workItemRepairService';

import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { linkPrByIdentifier } from '../helpers/prLink';

// A REPAIR THAT FOUND NOTHING TO FIX OPENS THE MERGE GATE AGAIN (MOTIR-13180;
// `docs/decisions/approval-gates.md` §4 EIGHTH AMENDMENT).
//
// One queue exit's life has THREE writers, and each can come first: the `dequeued`
// webhook (`recordExit`), the merge group's `check_run` webhook (`attachFailingCheck`),
// and the reconcile tick, which reads the group's check runs from GitHub when the
// `check_run` delivery never came. Whatever the order, the card must end in the same
// place. So every conclusion is driven through every ordering:
//
//   A — the check's conclusion BEFORE the exit;
//   B — the exit, THEN the conclusion;
//   C — the exit only; the reconcile tick asks the host.
//
// Real Postgres, webhooks posted through the real handler, the tick called directly.
// GitHub's HTTP (the check-runs read, the merge call) and the token mint are the only
// stubs.

const PASSWORD = 'hunter2hunter2';
const KIND = 'pull_request_approval';
const github = getGitProvider('github') as Required<GitProvider>;

const FIXTURE = (name: string) =>
  JSON.parse(
    readFileSync(join(process.cwd(), 'tests/fixtures/github/merge-queue', `${name}.json`), 'utf8'),
  ).payload as Record<string, unknown>;
const DEQUEUED = FIXTURE('dequeued-ci-failure');

interface Tenant {
  installationId: string;
  repos: { web: string; api: string };
}
const TENANT: Tenant = {
  installationId: 'inst-nothing-to-fix',
  repos: { web: '8601', api: '8602' },
};
type RepoName = keyof Tenant['repos'];

const installation = (t: Tenant) => ({
  id: t.installationId,
  account: { login: 'moooon', type: 'Organization' },
});
const repository = (t: Tenant, repo: RepoName) => ({ id: Number(t.repos[repo]) });

type Scenario = Awaited<ReturnType<typeof makeScenario>>;

async function makeScenario(email: string, mode: 'manual' | 'auto') {
  const user = await usersService.createUser({ email, password: PASSWORD, name: 'Owner' });
  const { workspace } = await workspacesService.createWorkspace({
    name: `Acme ${email}`,
    ownerUserId: user.id,
  });
  const project = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: user.id,
    name: 'Acme',
    identifier: 'ACME',
  });
  await adminDb.project.update({
    where: { id: project.id },
    data: { prMergeMode: mode, prMergeModeDecidedAt: new Date() },
  });
  await githubInstallationService.persistInstallation({
    workspaceId: workspace.id,
    installation: {
      installationId: TENANT.installationId,
      accountLogin: 'moooon',
      accountType: 'Organization',
    },
    repos: (Object.keys(TENANT.repos) as RepoName[]).map((name) => ({
      providerRepoId: TENANT.repos[name],
      owner: 'moooon',
      name,
      defaultBranch: 'main',
      archived: false,
    })),
  });
  return {
    user,
    workspace,
    project,
    tenant: TENANT,
    ctx: { userId: user.id, workspaceId: workspace.id },
  };
}

let guid = 0;

/** The `dequeued` delivery, the captured body re-pointed at `repo#number` and `reason`. */
const eject = (s: Scenario, number: number, headSha: string, reason: string) => {
  const pr = structuredClone(DEQUEUED['pull_request']) as Record<string, unknown>;
  pr['number'] = number;
  pr['head'] = { ...(pr['head'] as Record<string, unknown>), sha: headSha };
  return githubWebhookService.handleEvent(
    'pull_request',
    {
      ...DEQUEUED,
      reason,
      number,
      installation: installation(s.tenant),
      repository: repository(s.tenant, 'web'),
      pull_request: pr,
    },
    `gate-guid-${++guid}`,
  );
};

const green = (s: Scenario, repo: RepoName, number: number, headSha: string) =>
  githubWebhookService.handleEvent('check_run', {
    action: 'completed',
    installation: installation(s.tenant),
    repository: repository(s.tenant, repo),
    check_run: {
      head_sha: headSha,
      status: 'completed',
      conclusion: 'success',
      name: 'CI',
      check_suite: { id: 1, head_branch: null },
      pull_requests: [{ number }],
    },
  });

const headRefOf = (identifier: string, number: number) => `subtask/${identifier}-${number}`;

async function card(s: Scenario, prs: Array<[RepoName, number]>) {
  const item = await workItemsService.createWorkItem(
    { projectId: s.project.id, kind: 'task', title: 'Throttle the public API' },
    s.ctx,
  );
  await workItemsService.updateStatus(item.id, 'in_progress', s.ctx);
  for (const [repo, number] of prs) {
    const headRef = headRefOf(item.identifier, number);
    await linkPrByIdentifier({
      identifier: item.identifier,
      owner: 'moooon',
      name: repo,
      number,
      headRef,
    });
    await githubWebhookService.handleEvent('pull_request', {
      action: 'opened',
      installation: installation(s.tenant),
      repository: repository(s.tenant, repo),
      pull_request: {
        number,
        state: 'open',
        merged: false,
        merged_at: null,
        title: 'A change',
        head: { ref: headRef },
        base: { ref: 'main' },
        user: { id: 4242 },
      },
    });
  }
  return item;
}

const itemRow = (id: string) => adminDb.workItem.findUniqueOrThrow({ where: { id } });
const statusOf = async (id: string) => (await itemRow(id)).status;
const prRow = async (s: Scenario, number: number) => {
  const repos = await adminDb.githubRepo.findMany({ where: { workspaceId: s.workspace.id } });
  return adminDb.githubPullRequest.findFirstOrThrow({
    where: { number, repoId: { in: repos.map((r) => r.id) } },
  });
};
const gates = (workItemId: string) =>
  adminDb.approvalGate.findMany({
    where: { workItemId, kind: KIND },
    orderBy: { createdAt: 'asc' },
  });
const awaiting = async (workItemId: string) =>
  (await gates(workItemId)).filter((g) => g.state === 'awaiting');
const latestExit = async (s: Scenario, number: number) =>
  adminDb.githubPullRequestQueueExit.findFirstOrThrow({
    where: { pullRequestId: (await prRow(s, number)).id },
    orderBy: { createdAt: 'desc' },
  });

const stubHost = (answer: (number: number) => MergeChangeRequestResult) =>
  vi.spyOn(github, 'mergeChangeRequest').mockImplementation(async (args) => answer(args.number));
const enqueueAll = () => stubHost((n) => ({ outcome: 'enqueued', entryId: `MQE_${n}` }));

/** A manual card over web#7 and api#12, green, APPROVED and enqueued by the real press. */
async function approvedIntoTheQueue(email: string) {
  const s = await makeScenario(email, 'manual');
  const item = await card(s, [
    ['web', 7],
    ['api', 12],
  ]);
  await green(s, 'web', 7, 'sha-web');
  await green(s, 'api', 12, 'sha-api');
  expect(await statusOf(item.id)).toBe('in_review');
  const [gate] = await awaiting(item.id);
  enqueueAll();
  await pullRequestMergeService.approveAndMerge(
    { stamp: DECIDED_WITHOUT_A_READER, gateId: gate!.id, source: 'ui' },
    s.ctx,
  );
  expect(await statusOf(item.id)).toBe('approved');
  vi.restoreAllMocks();
  const approved = await adminDb.approvalGate.findUniqueOrThrow({ where: { id: gate!.id } });
  return { s, item, approved };
}

/** The merge group the queue built for web#7 — its `checks_requested`, re-pointed. */
const GROUP_SHA = 'f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2';
const checksRequested = (s: Scenario, number: number) => {
  const body = FIXTURE('merge-group-checks-requested');
  const group = body['merge_group'] as Record<string, unknown>;
  return githubWebhookService.handleEvent(
    'merge_group',
    {
      ...body,
      installation: installation(s.tenant),
      repository: { id: Number(s.tenant.repos.web), full_name: 'moooon/web' },
      merge_group: {
        ...group,
        head_sha: GROUP_SHA,
        head_ref: `refs/heads/gh-readonly-queue/main/pr-${number}-${group['base_sha'] as string}`,
      },
    },
    `gate-group-${++guid}`,
  );
};

/** What GitHub says the merge group's check runs are, or no answer at all. */
let groupRuns: Array<[name: string, conclusion: string]> | 'no-answer';
let fetchMock: ReturnType<typeof vi.fn>;
function installHost() {
  fetchMock = vi.fn(async (url: string) => {
    const checks = /\/repos\/[^/]+\/([^/]+)\/commits\/([0-9a-f]+)\/check-runs/.exec(url);
    if (checks) {
      if (checks[2] !== GROUP_SHA) {
        return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), { status: 200 });
      }
      if (groupRuns === 'no-answer') return new Response('{}', { status: 502 });
      return new Response(
        JSON.stringify({
          total_count: groupRuns.length,
          check_runs: groupRuns.map(([name, conclusion], i) => ({
            name,
            status: 'completed',
            conclusion,
            check_suite: { id: 77 },
            html_url: `https://github.com/moooon/web/actions/runs/1/job/${i + 1}`,
            completed_at: `2026-09-28T15:4${i}:00Z`,
          })),
        }),
        { status: 200 },
      );
    }
    const one = /\/repos\/[^/]+\/([^/]+)\/pulls\/(\d+)$/.exec(url);
    if (one) {
      return new Response(
        JSON.stringify({
          number: Number(one[2]),
          state: 'open',
          merged: false,
          merged_at: null,
          draft: false,
          title: 'A change',
          head: { ref: `subtask/x-${one[2]}` },
          base: { ref: 'main' },
          user: { id: 4242 },
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
}

const checkRun = (
  s: Scenario,
  number: number,
  sha: string,
  state: { status: 'in_progress' | 'completed'; conclusion: string | null },
) =>
  githubWebhookService.handleEvent('check_run', {
    action: state.status === 'completed' ? 'completed' : 'created',
    installation: installation(s.tenant),
    repository: repository(s.tenant, 'web'),
    check_run: {
      head_sha: sha,
      status: state.status,
      conclusion: state.conclusion,
      name: 'Lint',
      check_suite: { id: 2, head_branch: null },
      pull_requests: [{ number }],
    },
  });

/** A manual card over web#7, own checks green, thrown out of the queue by `reason`. */
async function ejectedCard(email: string, reason = 'CI_FAILURE') {
  const out = await approvedIntoTheQueue(email);
  await checksRequested(out.s, 7);
  await eject(out.s, 7, 'sha-web', reason);
  expect(await statusOf(out.item.id)).toBe('implemented');
  expect(await awaiting(out.item.id)).toEqual([]);
  return out;
}

async function claim(s: Scenario, key: string) {
  const claimed = await workItemRepairService.claimRepair(s.project.id, key, s.ctx);
  expect(claimed.outcome).toBe('claimed');
  return claimed.runId!;
}

const REASON =
  'The queue failed TypeScript on a type error in a file this branch never touched; main fixed it.';
const close = (s: Scenario, key: string, runId: string, reason: string | null = REASON) =>
  workItemRepairService.closeRepair(s.project.id, key, runId, 'nothing_to_fix', s.ctx, {
    reason: reason ?? undefined,
  });

const commentsOf = (workItemId: string) =>
  adminDb.comment.findMany({ where: { workItemId }, orderBy: { createdAt: 'asc' } });

beforeEach(async () => {
  await truncateAuthTables();
  _resetInstallationTokenCache();
  sent.length = 0;
  groupRuns = [];
  installHost();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('nothing to fix — the accepted close', () => {
  it('moves the card to In Review with ONE gate at the same head and leaves the reason on the card', async () => {
    const { s, item } = await ejectedCard('ntf-ok@example.com');
    const runId = await claim(s, item.identifier);

    const answer = await close(s, item.identifier, runId);

    expect(answer).toMatchObject({ open: false, status: 'succeeded', stopReason: 'completed' });
    expect(answer.nothingToFix).toEqual({ reopenedKeys: [item.identifier], headMoved: false });
    expect(await statusOf(item.id)).toBe('in_review');
    expect(await awaiting(item.id)).toHaveLength(1);
    expect(await latestExit(s, 7)).toMatchObject({ disposition: 'neutral' });
    expect((await itemRow(item.id)).fixReason).toBeNull();
    expect(await toFixIds(s)).not.toContain(item.id);
    const [note] = (await commentsOf(item.id)).filter((c) =>
      c.bodyMd.startsWith('**Nothing to fix.**'),
    );
    expect(note!.bodyMd).toContain(REASON);
    expect(note!.bodyMd).toContain('moooon/web#7');
    expect(sent.map((e) => e.name)).toContain('work-item/comment.created');
    expect(
      sent.some(
        (e) => e.name === 'work-item/transitioned' && e.data['toStatusKey'] === 'in_review',
      ),
    ).toBe(true);
  });

  it('is safe to repeat: the second close writes no second gate and no second comment', async () => {
    const { s, item } = await ejectedCard('ntf-repeat@example.com');
    const runId = await claim(s, item.identifier);
    await close(s, item.identifier, runId);

    const again = await close(s, item.identifier, runId);

    expect(again).toMatchObject({ open: false, stopReason: 'completed' });
    expect(again.nothingToFix).toBeUndefined();
    expect(await awaiting(item.id)).toHaveLength(1);
    expect(
      (await commentsOf(item.id)).filter((c) => c.bodyMd.startsWith('**Nothing to fix.**')),
    ).toHaveLength(1);
  });

  it('a second concurrent-style close on an open run finds no failure standing and refuses', async () => {
    const { s, item } = await ejectedCard('ntf-open-twice@example.com');
    const runId = await claim(s, item.identifier);
    await close(s, item.identifier, runId);
    // A run opened again by hand: the card is in review, nothing fails in the queue.
    await adminDb.dispatchRun.update({
      where: { id: runId },
      data: { status: 'running', endedAt: null, stopReason: null },
    });

    await expect(close(s, item.identifier, runId)).rejects.toMatchObject({
      why: 'not_implemented',
    });
    expect(await awaiting(item.id)).toHaveLength(1);
  });

  it('a new failure in the queue holds the card at Implemented again, asking nobody', async () => {
    const { s, item } = await ejectedCard('ntf-again@example.com');
    await close(s, item.identifier, await claim(s, item.identifier));
    const [gate] = await awaiting(item.id);
    enqueueAll();
    await pullRequestMergeService.approveAndMerge(
      { stamp: DECIDED_WITHOUT_A_READER, gateId: gate!.id, source: 'ui' },
      s.ctx,
    );
    vi.restoreAllMocks();
    installHost();
    await checksRequested(s, 7);

    await eject(s, 7, 'sha-web', 'CI_FAILURE');

    expect(await statusOf(item.id)).toBe('implemented');
    expect(await awaiting(item.id)).toEqual([]);
    expect(await latestExit(s, 7)).toMatchObject({ disposition: 'failure' });
  });

  it('a head that moved after the failure raises no gate and still closes the run', async () => {
    const { s, item } = await ejectedCard('ntf-moved@example.com');
    const runId = await claim(s, item.identifier);
    await checkRun(s, 7, 'sha-web-2', { status: 'in_progress', conclusion: null });

    const answer = await close(s, item.identifier, runId);

    expect(answer).toMatchObject({ open: false, stopReason: 'completed' });
    expect(answer.nothingToFix).toEqual({ reopenedKeys: [], headMoved: true });
    expect(await statusOf(item.id)).toBe('implemented');
    expect(await awaiting(item.id)).toEqual([]);
    expect(await latestExit(s, 7)).toMatchObject({ disposition: 'failure' });
    expect(
      (await commentsOf(item.id)).filter((c) => c.bodyMd.startsWith('**Nothing to fix.**')),
    ).toEqual([]);
  });
});

describe('nothing to fix — what the server refuses, writing nothing', () => {
  async function refused(
    email: string,
    prepare: (ctx: Awaited<ReturnType<typeof ejectedCard>>) => Promise<void>,
    why: string,
    reason: string | null = REASON,
  ) {
    const out = await ejectedCard(email);
    const { s, item } = out;
    const runId = await claim(s, item.identifier);
    await prepare(out);
    await expect(close(s, item.identifier, runId, reason)).rejects.toBeInstanceOf(
      RepairNothingToFixRefusedError,
    );
    await expect(close(s, item.identifier, runId, reason)).rejects.toMatchObject({ why });
    // Nothing moved, no gate, the repair is still open for another outcome.
    expect(await statusOf(item.id)).toBe('implemented');
    expect(await awaiting(item.id)).toEqual([]);
    expect(await latestExit(s, 7)).toMatchObject({ disposition: 'failure' });
    const run = await adminDb.dispatchRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe('running');
    expect(
      (await commentsOf(item.id)).filter((c) => c.bodyMd.startsWith('**Nothing to fix.**')),
    ).toEqual([]);
  }

  it('without a reason', async () => {
    await refused('ntf-no-reason@example.com', async () => {}, 'reason_required', null);
  });

  it('with a reason too short to name anything', async () => {
    await refused('ntf-short@example.com', async () => {}, 'reason_required', 'flaky');
  });

  it('with a reason over the limit', async () => {
    await refused('ntf-long@example.com', async () => {}, 'reason_required', 'x'.repeat(4001));
  });

  it('when an open pull request has failing checks of its own', async () => {
    await refused(
      'ntf-failing@example.com',
      async ({ s }) => {
        await checkRun(s, 7, 'sha-web', { status: 'completed', conclusion: 'failure' });
      },
      'checks_failing',
    );
  });

  it('when an open pull request still has checks running', async () => {
    await refused(
      'ntf-running@example.com',
      async ({ s }) => {
        await checkRun(s, 7, 'sha-web', { status: 'in_progress', conclusion: null });
      },
      'checks_running',
    );
  });

  it('when an open pull request conflicts with its base', async () => {
    await refused(
      'ntf-conflict@example.com',
      async ({ s }) => {
        await adminDb.githubPullRequest.update({
          where: { id: (await prRow(s, 7)).id },
          data: { mergeableState: 'dirty', mergeableStateHeadSha: 'sha-web' },
        });
      },
      'conflicted',
    );
  });

  it('when an open pull request is behind a base that requires it up to date', async () => {
    await refused(
      'ntf-behind@example.com',
      async ({ s }) => {
        await adminDb.githubPullRequest.update({
          where: { id: (await prRow(s, 7)).id },
          data: { mergeableState: 'behind', mergeableStateHeadSha: 'sha-web' },
        });
      },
      'out_of_date',
    );
  });

  it('when the project merges on its own — there is no gate to open', async () => {
    await refused(
      'ntf-auto@example.com',
      async ({ s }) => {
        await adminDb.project.update({
          where: { id: s.project.id },
          data: { prMergeMode: 'auto' },
        });
      },
      'not_manual',
    );
  });

  it('when the repair was not for a merge-queue failure', async () => {
    const s = await makeScenario('ntf-red@example.com', 'manual');
    const item = await card(s, [['web', 7]]);
    await checkRun(s, 7, 'sha-red', { status: 'completed', conclusion: 'failure' });
    await workItemsService.updateStatus(item.id, 'implemented', s.ctx);
    const runId = await claim(s, item.identifier);

    await expect(close(s, item.identifier, runId)).rejects.toMatchObject({
      why: 'not_queue_failure',
    });
    expect(await statusOf(item.id)).toBe('implemented');
    expect(await awaiting(item.id)).toEqual([]);
  });

  it('when the repair is somebody else’s run', async () => {
    const { s, item } = await ejectedCard('ntf-notmine@example.com');
    await expect(close(s, item.identifier, 'run_nobody')).rejects.toMatchObject({
      code: 'REPAIR_RUN_NOT_FOUND',
    });
  });
});

const toFixIds = async (s: Scenario) =>
  (await homeService.listToFix({ ...s.ctx, projectId: s.project.id })).items.map((r) => r.id);
