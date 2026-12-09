import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { getGitProvider } from '@/lib/git';
import type { GitProvider } from '@/lib/git/provider';
import type { ChangeRequestMergeability } from '@/lib/git/types';
import { pullRequestHeadMoved } from '@/lib/jobs/definitions/pullRequestHeadMoved';
import { jobServices } from '@/lib/jobs/services';
import type { PullRequestHeadMovedData } from '@/lib/jobs/types';
import { homeService } from '@/lib/services/homeService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import { linkPrByIdentifier } from '../helpers/prLink';

// A NEW PULL REQUEST IS ASKED WHETHER IT MERGES (Bug MOTIR-12747), against a REAL
// Postgres, through the real webhook service and the real job dispatcher — the only
// thing stubbed is the host's mergeability read.
//
// A branch cut before its base moved conflicts from the moment its pull request is
// opened. The base push's re-read listed its members before this one existed, there
// has been no `synchronize`, and GitHub runs no CI on a conflicting pull request — so
// until this card the `opened` delivery asked nothing and the card sat off To fix until
// the reconcile tick found the row quiet, 10–15 minutes later. Now `opened` and
// `reopened` mark the reading PENDING at the head and enqueue `pull-request/head-moved`,
// exactly as a `synchronize` does (MOTIR-7063).

const PASSWORD = 'hunter2hunter2';
const INSTALLATION_ID = 'inst-opened-mergeability';
const REPO_PROVIDER_ID = '12747';
const INSTALLATION = { id: INSTALLATION_ID, account: { login: 'moooon', type: 'Organization' } };
const HEAD_MOVED = 'pull-request/head-moved';

type Scenario = Awaited<ReturnType<typeof makeScenario>>;

async function makeScenario(email: string) {
  const user = await usersService.createUser({ email, password: PASSWORD, name: 'Owner' });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Acme',
    ownerUserId: user.id,
  });
  const project = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: user.id,
    name: 'Acme',
    identifier: 'ACME',
  });
  const ctx = { userId: user.id, workspaceId: workspace.id };
  await githubInstallationService.persistInstallation({
    workspaceId: workspace.id,
    installation: {
      installationId: INSTALLATION_ID,
      accountLogin: 'moooon',
      accountType: 'Organization',
    },
    repos: [
      {
        providerRepoId: REPO_PROVIDER_ID,
        owner: 'moooon',
        name: 'acme',
        defaultBranch: 'main',
        archived: false,
      },
    ],
  });
  return { user, workspace, project, ctx };
}

/** A `pull_request` delivery as GitHub sends it: the head NAMES ITS COMMIT. */
function pullRequestPayload(
  action: string,
  number: number,
  headRef: string,
  headSha: string,
  extra: Record<string, unknown> = {},
) {
  return {
    action,
    installation: INSTALLATION,
    repository: { id: Number(REPO_PROVIDER_ID) },
    pull_request: {
      number,
      state: action === 'closed' ? 'closed' : 'open',
      merged: false,
      title: `A change (${headRef})`,
      head: { ref: headRef, sha: headSha },
      base: { ref: 'main' },
      user: { id: 4242 },
      updated_at: '2026-12-09T19:01:03Z',
      ...extra,
    },
  };
}

const deliver = (payload: Record<string, unknown>) =>
  githubWebhookService.handleEvent('pull_request', payload);

/** A green CI verdict for one pull request at one commit. */
const green = (number: number, headSha: string) =>
  githubWebhookService.handleEvent('check_suite', {
    action: 'completed',
    installation: INSTALLATION,
    repository: { id: Number(REPO_PROVIDER_ID) },
    check_suite: {
      head_sha: headSha,
      head_branch: null,
      status: 'completed',
      conclusion: 'success',
      app: { slug: 'github-actions' },
      pull_requests: [{ number }],
    },
  });

/** A card whose run linked pull request `number` and then opened it at `headSha` — the
 *  run's ordinary delivery, which leaves the card at `implemented`. */
async function cardOpenedAt(s: Scenario, title: string, number: number, headSha: string) {
  const item = await workItemsService.createWorkItem(
    { projectId: s.project.id, kind: 'task', title },
    s.ctx,
  );
  await workItemsService.updateStatus(item.id, 'in_progress', s.ctx);
  const headRef = `subtask/${item.identifier}-${number}`;
  await linkPrByIdentifier({
    identifier: item.identifier,
    owner: 'moooon',
    name: 'acme',
    number,
    headRef,
  });
  await deliver(pullRequestPayload('opened', number, headRef, headSha));
  expect(await statusOf(item.id)).toBe('implemented');
  return { item, headRef };
}

async function statusOf(workItemId: string): Promise<string> {
  return (await adminDb.workItem.findUniqueOrThrow({ where: { id: workItemId } })).status;
}

async function fixReasonOf(workItemId: string) {
  return (await adminDb.workItem.findUniqueOrThrow({ where: { id: workItemId } })).fixReason;
}

async function rowOf(number: number) {
  return adminDb.githubPullRequest.findFirstOrThrow({ where: { number } });
}

async function readingOf(number: number) {
  const row = await rowOf(number);
  return [row.mergeableState, row.mergeableStateHeadSha];
}

async function awaitingGatesOf(workItemId: string) {
  return adminDb.approvalGate.findMany({ where: { workItemId, state: 'awaiting' } });
}

/** Every `pull-request/head-moved` run the dispatcher ENQUEUED, with the event it
 *  carries — what actually leaves the webhook, deduplicated by the engine. */
async function headMovedRuns() {
  const runs = await adminDb.jobQueueRun.findMany({
    where: { jobId: HEAD_MOVED },
    orderBy: { runAt: 'asc' },
  });
  const events = await adminDb.jobEvent.findMany({
    where: { id: { in: runs.map((r) => r.eventId).filter((id): id is string => !!id) } },
  });
  return runs.map((run) => ({
    idempotencyKey: run.idempotencyKey,
    data: events.find((e) => e.id === run.eventId)?.data as unknown as PullRequestHeadMovedData,
  }));
}

/** Answer the host's mergeability read — the one thing that leaves the process. */
function stubHostReading(answer: Partial<ChangeRequestMergeability>) {
  const github = getGitProvider('github') as Required<GitProvider>;
  return vi
    .spyOn(github, 'readChangeRequestMergeability')
    .mockResolvedValue({ mergeable: null, mergeableState: null, headSha: null, ...answer });
}

/** Run the ENQUEUED head-moved job's own handler on the event the webhook sent, with a
 *  step API that executes steps and records sleeps. */
async function runEnqueuedHeadMoved(data: PullRequestHeadMovedData) {
  const slept: number[] = [];
  const ctx = {
    event: { name: HEAD_MOVED, data },
    attempt: 0,
    step: {
      run: async <T>(_id: string, fn: () => T | Promise<T>): Promise<T> => fn(),
      sleep: async (_id: string, ms: number | string) => {
        slept.push(Number(ms));
      },
    },
  };
  const result = await (
    pullRequestHeadMoved.handler as unknown as (
      c: typeof ctx,
      s: typeof jobServices,
    ) => Promise<Record<string, unknown>>
  )(ctx, jobServices);
  return { result, slept };
}

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  _resetInstallationTokenCache();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('an `opened` delivery asks whether the pull request merges (MOTIR-12747)', () => {
  it('marks the reading pending at its head AFTER the mirror row is written, and enqueues ONE head-moved read for that head', async () => {
    const s = await makeScenario('opened-asks@example.com');
    await cardOpenedAt(s, 'Opened onto a moved base', 61, 'sha-open');

    const row = await rowOf(61);
    // The mirror row the sync wrote carries the head, and the reading is OWED there.
    expect(row.headSha).toBe('sha-open');
    expect(await readingOf(61)).toEqual(['unknown', 'sha-open']);
    expect(await headMovedRuns()).toEqual([
      {
        idempotencyKey: `${row.id}:sha-open:opened`,
        data: {
          workspaceId: s.workspace.id,
          pullRequestId: row.id,
          number: 61,
          headSha: 'sha-open',
          idempotencyKey: `${row.id}:sha-open:opened`,
        },
      },
    ]);
  });

  it('a pull request opened CONFLICTING is `conflicted` in To fix once the read answers `dirty` — no reconcile tick', async () => {
    const s = await makeScenario('opened-dirty@example.com');
    const { item } = await cardOpenedAt(s, 'Cut before the base moved', 62, 'sha-old');
    expect(await fixReasonOf(item.id)).toBeNull();

    const [run] = await headMovedRuns();
    stubHostReading({ mergeable: false, mergeableState: 'dirty', headSha: 'sha-old' });
    const { result, slept } = await runEnqueuedHeadMoved(run!.data);

    expect(result).toMatchObject({ outcome: 'conflicted', passes: 1 });
    expect(slept).toEqual([]);
    expect(await readingOf(62)).toEqual(['dirty', 'sha-old']);
    expect(await fixReasonOf(item.id)).toBe('conflicted');
    const toFix = await homeService.listToFix({
      userId: s.user.id,
      workspaceId: s.workspace.id,
      projectId: s.project.id,
    });
    expect(toFix.items.find((row) => row.id === item.id)?.fixReason).toBe('conflicted');
    expect(await statusOf(item.id)).toBe('implemented');
  });

  it('a pull request that opens CLEAN ends `clean` at its head, and its green promotes exactly as before — one gate', async () => {
    const s = await makeScenario('opened-clean@example.com');
    const { item } = await cardOpenedAt(s, 'Opened clean', 63, 'sha-clean');

    // Green before the host has answered waits on the owed reading (MOTIR-7063's rule).
    await green(63, 'sha-clean');
    expect(await statusOf(item.id)).toBe('implemented');
    expect(await awaitingGatesOf(item.id)).toEqual([]);

    const [run] = await headMovedRuns();
    stubHostReading({ mergeable: true, mergeableState: 'clean', headSha: 'sha-clean' });
    const { result } = await runEnqueuedHeadMoved(run!.data);

    expect(result).toMatchObject({ outcome: 'clean', promoted: 1 });
    expect(await readingOf(63)).toEqual(['clean', 'sha-clean']);
    expect(await fixReasonOf(item.id)).toBeNull();
    expect(await statusOf(item.id)).toBe('in_review');
    expect((await awaitingGatesOf(item.id)).map((g) => g.subjectVersion)).toEqual([
      'moooon/acme#63@sha-clean',
    ]);
  });

  it('a REDELIVERED `opened` for the same head enqueues no second read', async () => {
    const s = await makeScenario('opened-redelivered@example.com');
    const { headRef } = await cardOpenedAt(s, 'Delivered twice', 64, 'sha-once');

    await deliver(pullRequestPayload('opened', 64, headRef, 'sha-once'));

    const runs = await headMovedRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.data.headSha).toBe('sha-once');
  });

  it('asks nothing of a delivery that names no head commit, or a repository nobody connected', async () => {
    const s = await makeScenario('opened-unaskable@example.com');
    const item = await workItemsService.createWorkItem(
      { projectId: s.project.id, kind: 'task', title: 'Unaskable' },
      s.ctx,
    );
    const headRef = `subtask/${item.identifier}-65`;
    const noSha = pullRequestPayload('opened', 65, headRef, 'unused');
    (noSha.pull_request.head as { sha?: string }).sha = undefined;
    await deliver(noSha);
    await deliver({
      ...pullRequestPayload('opened', 66, headRef, 'sha-elsewhere'),
      repository: { id: 999_999 },
    });

    await deliver({
      ...pullRequestPayload('opened', 67, headRef, 'sha-other-install'),
      installation: { ...INSTALLATION, id: 'inst-nobody-connected' },
    });
    // A `reopened` that raced a later close: the row says closed, and a closed pull
    // request is no merge question.
    await deliver(pullRequestPayload('reopened', 68, headRef, 'sha-raced', { state: 'closed' }));

    expect(await headMovedRuns()).toEqual([]);
    expect(await readingOf(65)).toEqual([null, null]);
    expect(await readingOf(68)).toEqual([null, null]);
  });

  it('a store that refuses the write never fails the delivery: the sync stands and nothing is asked', async () => {
    const s = await makeScenario('opened-store-refuses@example.com');
    const { githubPullRequestRepository } =
      await import('@/lib/repositories/githubPullRequestRepository');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(githubPullRequestRepository, 'markMergeabilityPending').mockRejectedValue(
      new Error('store down'),
    );

    const { item } = await cardOpenedAt(s, 'Refused', 69, 'sha-refused');

    expect(await statusOf(item.id)).toBe('implemented');
    expect(await headMovedRuns()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      '[githubWebhookService] could not ask whether a new pull request merges',
      { error: 'store down' },
    );
  });
});

describe('a `reopened` delivery asks again (MOTIR-12747)', () => {
  it('replaces the reading kept from before the close with pending at the head, and enqueues a read even at an UNCHANGED head', async () => {
    const s = await makeScenario('reopened-asks@example.com');
    const { item, headRef } = await cardOpenedAt(s, 'Closed and reopened', 71, 'sha-same');
    const [opened] = await headMovedRuns();
    stubHostReading({ mergeable: true, mergeableState: 'clean', headSha: 'sha-same' });
    await runEnqueuedHeadMoved(opened!.data);
    vi.restoreAllMocks();
    expect(await readingOf(71)).toEqual(['clean', 'sha-same']);

    await deliver(pullRequestPayload('closed', 71, headRef, 'sha-same'));
    await deliver(
      pullRequestPayload('reopened', 71, headRef, 'sha-same', {
        updated_at: '2026-12-10T08:00:00Z',
      }),
    );

    const row = await rowOf(71);
    expect(await readingOf(71)).toEqual(['unknown', 'sha-same']);
    const runs = await headMovedRuns();
    expect(runs.map((r) => r.idempotencyKey)).toEqual([
      `${row.id}:sha-same:opened`,
      `${row.id}:sha-same:reopened:2026-12-10T08:00:00Z`,
    ]);

    // The base moved while it was closed: the reopened head conflicts.
    stubHostReading({ mergeable: false, mergeableState: 'dirty', headSha: 'sha-same' });
    const { result } = await runEnqueuedHeadMoved(runs[1]!.data);
    expect(result).toMatchObject({ outcome: 'conflicted' });
    expect(await readingOf(71)).toEqual(['dirty', 'sha-same']);
    expect(await fixReasonOf(item.id)).toBe('conflicted');
  });

  it('a reopen whose payload carries no `updated_at` still asks, keyed on the head alone', async () => {
    const s = await makeScenario('reopened-no-time@example.com');
    const { headRef } = await cardOpenedAt(s, 'No timestamp', 72, 'sha-x');
    await deliver(pullRequestPayload('closed', 72, headRef, 'sha-x'));
    await deliver(pullRequestPayload('reopened', 72, headRef, 'sha-x', { updated_at: null }));

    const row = await rowOf(72);
    expect((await headMovedRuns()).map((r) => r.idempotencyKey)).toEqual([
      `${row.id}:sha-x:opened`,
      `${row.id}:sha-x:reopened:unknown`,
    ]);
  });

  it('a redelivered `reopened` for the same reopen enqueues no second read', async () => {
    const s = await makeScenario('reopened-redelivered@example.com');
    const { headRef } = await cardOpenedAt(s, 'Reopened twice over', 73, 'sha-y');
    await deliver(pullRequestPayload('closed', 73, headRef, 'sha-y'));
    const reopen = pullRequestPayload('reopened', 73, headRef, 'sha-y', {
      updated_at: '2026-12-10T09:00:00Z',
    });
    await deliver(reopen);
    await deliver(reopen);

    expect(await headMovedRuns()).toHaveLength(2);
  });
});
