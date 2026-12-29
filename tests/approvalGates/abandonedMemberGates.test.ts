import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: vi.fn(async () => undefined) }));

import { db } from '@/lib/db';
import { DECIDED_WITHOUT_A_READER } from '@/lib/approvalGates/stamp';
import { agentReviewGateHandler } from '@/lib/approvalGates/agentReviewHandler';
import { deliveriesVersion } from '@/lib/approvalGates/deliverySetVersion';
import {
  isLiveDelivery,
  listOwnDeliveriesWithChecks,
  withoutAncestorDeliveries,
} from '@/lib/approvalGates/ownDeliveries';
import { withoutAncestorDeliveriesForCards } from '@/lib/approvalGates/ownDeliveriesForCards';
import { pullRequestApprovalGateHandler } from '@/lib/approvalGates/pullRequestApprovalHandler';
import { ownDeliverySetVersion } from '@/lib/agentReview/ownVersion';
import { getGitProvider } from '@/lib/git';
import type { GitProvider } from '@/lib/git/provider';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { approvalGateRepository } from '@/lib/repositories/approvalGateRepository';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { gateSetFor, reconcileGatesFor } from '@/lib/services/gateSetFor';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { projectsService } from '@/lib/services/projectsService';
import { withdrawPullRequestApprovalGatesOnReopen } from '@/lib/services/pullRequestApprovalGates';
import { pullRequestMergeService } from '@/lib/services/pullRequestMergeService';
import { reviewDismissalService } from '@/lib/services/reviewDismissalService';
import { readReviewStates } from '@/lib/services/reviewStateService';
import { reviewVerdictService } from '@/lib/services/reviewVerdictService';
import { usersService } from '@/lib/services/usersService';
import { workItemsService } from '@/lib/services/workItemsService';
import { workspacesService } from '@/lib/services/workspacesService';
import { isAbandonedDelivery } from '@/lib/workItems/deliverySet';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { linkPrByIdentifier } from '../helpers/prLink';

// A PULL REQUEST CLOSED WITHOUT MERGING IS ABANDONED, AND THE GATES ASK ABOUT WHAT IS LEFT
// (Bug MOTIR-13527; `approval-gates.md` §8 decision 4, amended again), against a REAL
// Postgres through the real webhook service — the doors a GitHub delivery walks.
//
// Before the fix a closed, unmerged member stayed in the card's own set as a member that
// could never be merged, so the card was asked nothing for as long as it stayed linked:
// MOTIR-13386 sat at In Review, every check green, with `gate: null`. The reproduction is
// the first case below; it failed at the base commit with `awaited: []`.

// The last block is the MERGED member's half of the same question (Bug MOTIR-13697): a pull
// request that merged before Motir stored heads has no commit to name, and is settled all
// the same.

const PASSWORD = 'hunter2hunter2';
const INSTALLATION_ID = 'inst-abandoned-member';
const REPO_PROVIDER_ID = '13527';
const INSTALLATION = { id: INSTALLATION_ID, account: { login: 'moooon', type: 'Organization' } };
const MERGE = 'pull_request_approval' as const;
const REVIEW = 'agent_review' as const;
const ACCEPTANCE = 'acceptance_result' as const;
type GateKind = typeof MERGE | typeof REVIEW | typeof ACCEPTANCE;
const github = getGitProvider('github') as Required<GitProvider>;

type Scenario = Awaited<ReturnType<typeof makeScenario>>;

async function makeScenario(slug: string, opts: { reviewAgent?: boolean; auto?: boolean } = {}) {
  const user = await usersService.createUser({
    email: `owner-${slug}@example.com`,
    password: PASSWORD,
    name: 'Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: `Acme ${slug}`,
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
    data: {
      prMergeMode: opts.auto ? 'auto' : 'manual',
      prMergeModeDecidedAt: new Date(),
      reviewAgentEnabled: opts.reviewAgent ?? false,
    },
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

function pullRequestPayload(action: string, number: number, headRef: string, extra = {}) {
  return {
    action,
    installation: INSTALLATION,
    repository: { id: Number(REPO_PROVIDER_ID) },
    pull_request: {
      number,
      state: action === 'closed' ? 'closed' : 'open',
      merged: false,
      title: `A change (${headRef})`,
      head: { ref: headRef },
      base: { ref: 'main' },
      user: { id: 4242 },
      ...extra,
    },
  };
}

const headRefOf = (identifier: string, number: number) => `subtask/${identifier}-${number}`;

const pullRequest = (action: string, identifier: string, number: number, extra = {}) =>
  githubWebhookService.handleEvent(
    'pull_request',
    pullRequestPayload(action, number, headRefOf(identifier, number), extra),
  );

/** A CI verdict for one pull request at one commit. */
const ci = (conclusion: string | null, headSha: string, number: number, status = 'completed') =>
  githubWebhookService.handleEvent('check_suite', {
    action: 'completed',
    installation: INSTALLATION,
    repository: { id: Number(REPO_PROVIDER_ID) },
    check_suite: {
      head_sha: headSha,
      head_branch: null,
      status,
      conclusion,
      app: { slug: 'github-actions' },
      pull_requests: [{ number }],
    },
  });

async function openLinked(identifier: string, number: number) {
  await linkPrByIdentifier({
    identifier,
    owner: 'moooon',
    name: 'acme',
    number,
    headRef: headRefOf(identifier, number),
  });
  await pullRequest('opened', identifier, number);
}

/** A card delivered by one pull request per number, linked and opened, at `implemented`. */
async function cardWithPrs(
  s: Scenario,
  numbers: number[],
  kind: 'task' | 'story' = 'task',
  parentId?: string,
) {
  const item = await workItemsService.createWorkItem(
    { projectId: s.project.id, kind, title: 'Two pull requests', parentId },
    s.ctx,
  );
  await workItemsService.updateStatus(item.id, 'in_progress', s.ctx);
  for (const number of numbers) await openLinked(item.identifier, number);
  return item;
}

const statusOf = async (workItemId: string) =>
  (await adminDb.workItem.findUniqueOrThrow({ where: { id: workItemId } })).status;

const gatesOf = (workItemId: string, kind: GateKind) =>
  adminDb.approvalGate.findMany({ where: { workItemId, kind }, orderBy: { createdAt: 'asc' } });

const awaitingOf = async (workItemId: string, kind: GateKind = MERGE) =>
  (await gatesOf(workItemId, kind)).filter((gate) => gate.state === 'awaiting');

const awaitedVersions = async (workItemId: string, kind: GateKind = MERGE) =>
  (await awaitingOf(workItemId, kind)).map((gate) => gate.subjectVersion);

const history = async (workItemId: string, kind: GateKind = MERGE) =>
  (await gatesOf(workItemId, kind)).map((gate) => [gate.state, gate.supersededCause]);

const V11 = 'moooon/acme#11@sha-a';
const V12 = 'moooon/acme#12@sha-b';
const BOTH = `${V11},${V12}`;

/** A card at In Review on two green pull requests, asked its one question over both. */
async function reviewedOverBoth(
  slug: string,
  opts: { reviewAgent?: boolean; auto?: boolean } = {},
) {
  const s = await makeScenario(slug, opts);
  const item = await cardWithPrs(s, [11, 12]);
  await ci('success', 'sha-a', 11);
  await ci('success', 'sha-b', 12);
  expect(await statusOf(item.id)).toBe('in_review');
  return { s, item };
}

const closeUnmerged = (identifier: string, number: number) =>
  pullRequest('closed', identifier, number);

const inTx = <T>(s: Scenario, fn: Parameters<typeof withWorkspaceContext<T>>[1]) =>
  withWorkspaceContext(s.ctx, fn);

/** The card's stored row, for the loader. */
const cardRow = async (s: Scenario, id: string) =>
  inTx(s, async (tx) => (await workItemRepository.findById(id, tx))!);

/** A current acceptance receipt for the story, written the way the fixtures write one. */
async function receiptFor(s: Scenario, storyId: string) {
  return adminDb.acceptanceEvidence.create({
    data: {
      workspaceId: s.workspace.id,
      workItemId: storyId,
      commitSha: 'sha-a',
    },
  });
}

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe(
    'TRUNCATE TABLE "acceptance_evidence", "approval_gate" RESTART IDENTITY CASCADE',
  );
  _resetInstallationTokenCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('the three outcomes — open is asked about, merged is settled, closed and unmerged is abandoned', () => {
  it('`isAbandonedDelivery` is true only for a pull request closed and never merged', () => {
    expect(isAbandonedDelivery({ state: 'closed', merged: false })).toBe(true);
    expect(isAbandonedDelivery({ state: 'closed', merged: true })).toBe(false);
    expect(isAbandonedDelivery({ state: 'open', merged: false })).toBe(false);
  });

  it('`isLiveDelivery` keeps a row whose pull request the reader cannot see', () => {
    expect(isLiveDelivery({ pullRequest: null })).toBe(true);
    expect(isLiveDelivery({ pullRequest: { state: 'open', merged: false } })).toBe(true);
    expect(isLiveDelivery({ pullRequest: { state: 'closed', merged: true } })).toBe(true);
    expect(isLiveDelivery({ pullRequest: { state: 'closed', merged: false } })).toBe(false);
  });
});

describe('a member closed without merging: the card is asked about the open member alone', () => {
  it('REPRODUCTION — the close withdraws the question over both and asks at once about the one still open', async () => {
    const { item } = await reviewedOverBoth('close');
    expect(await awaitedVersions(item.id)).toEqual([BOTH]);

    const closed = await closeUnmerged(item.identifier, 12);

    // The close does not pull the card back: its other pull request is still open.
    expect(closed).toMatchObject({ outcome: 'abandoned_member' });
    expect(await statusOf(item.id)).toBe('in_review');
    expect(await history(item.id)).toEqual([
      ['superseded', 'member_closed'],
      ['awaiting', null],
    ]);
    // The subject version names only the open member.
    expect(await awaitedVersions(item.id)).toEqual([V11]);
  });

  it('with the review agent on, the REVIEW question is asked instead, over the same one member', async () => {
    const { item } = await reviewedOverBoth('close-review', { reviewAgent: true });
    expect(await awaitedVersions(item.id, REVIEW)).toEqual([BOTH]);

    await closeUnmerged(item.identifier, 12);

    expect(await awaitedVersions(item.id, REVIEW)).toEqual([V11]);
    expect(await awaitingOf(item.id, MERGE)).toEqual([]);
    expect(await history(item.id, REVIEW)).toEqual([
      ['superseded', 'member_closed'],
      ['awaiting', null],
    ]);
  });

  it('a card ALREADY held this way gets its question on the next re-evaluation — the reconcile’s own call', async () => {
    // The state the defect left behind: a closed member, an open green one, the card at In
    // Review and no question. Built by retiring the question the fixed close raised.
    const { s, item } = await reviewedOverBoth('held');
    await closeUnmerged(item.identifier, 12);
    await adminDb.approvalGate.deleteMany({ where: { workItemId: item.id } });

    const raised = await inTx(s, async (tx) =>
      reconcileGatesFor((await workItemRepository.findById(item.id, tx))!, tx),
    );

    expect(raised).toEqual([MERGE]);
    expect(await awaitedVersions(item.id)).toEqual([V11]);
  });

  it('the open member NOT green asks nothing; its next green asks about it alone', async () => {
    const s = await makeScenario('close-red');
    const item = await cardWithPrs(s, [11, 12]);
    await ci('success', 'sha-b', 12);
    await closeUnmerged(item.identifier, 12);
    expect(await awaitingOf(item.id)).toEqual([]);

    await ci('success', 'sha-a', 11);

    expect(await statusOf(item.id)).toBe('in_review');
    expect(await awaitedVersions(item.id)).toEqual([V11]);
  });
});

describe('the loader — `gateSetFor` over a closed, unmerged delivery', () => {
  it('leaves the abandoned member out of the members, the version and the blocked list', async () => {
    const { s, item } = await reviewedOverBoth('loader');
    await closeUnmerged(item.identifier, 12);

    const set = await inTx(s, async (tx) => gateSetFor(await cardRow(s, item.id), tx));

    expect(set.awaited).toEqual([{ kind: MERGE, subjectId: item.id, subjectVersion: V11 }]);
    expect(set.primary).toBe(MERGE);
    expect(set.blockedMembers).toEqual([]);
    expect(set.deliversPullRequests).toBe(true);
    expect(set.ownsNoLinkedPullRequest).toBe(false);
  });

  it('a set whose ONLY member was closed without merging asks nothing, and owns none of its links', async () => {
    const s = await makeScenario('loader-only');
    const item = await cardWithPrs(s, [11]);
    await ci('success', 'sha-a', 11);
    expect(await awaitedVersions(item.id)).toEqual([V11]);

    const closed = await closeUnmerged(item.identifier, 11);

    // Its only pull request abandoned, the card's work is: it goes back to In Progress.
    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'in_progress' });
    expect(await statusOf(item.id)).toBe('in_progress');
    expect(await awaitingOf(item.id)).toEqual([]);
    expect(await history(item.id)).toEqual([['superseded', 'member_closed']]);
    // Forced back into review, the card is still asked nothing.
    await adminDb.workItem.update({ where: { id: item.id }, data: { status: 'in_review' } });
    const set = await inTx(s, async (tx) => gateSetFor(await cardRow(s, item.id), tx));
    expect(set.awaited).toEqual([]);
    expect(set.deliversPullRequests).toBe(false);
    expect(set.ownsNoLinkedPullRequest).toBe(true);
    expect(await inTx(s, async (tx) => reconcileGatesFor(await cardRow(s, item.id), tx))).toEqual(
      [],
    );
  });

  it('one MERGED member and one abandoned member ask nothing', async () => {
    const { s, item } = await reviewedOverBoth('loader-merged');
    await closeUnmerged(item.identifier, 12);
    await pullRequest('closed', item.identifier, 11, { merged: true });

    await adminDb.workItem.update({ where: { id: item.id }, data: { status: 'in_review' } });
    const set = await inTx(s, async (tx) => gateSetFor(await cardRow(s, item.id), tx));

    expect(set.awaited).toEqual([]);
    expect(await awaitingOf(item.id)).toEqual([]);
  });

  it('a STORY whose only pull request was abandoned is not asked its acceptance question either', async () => {
    const s = await makeScenario('loader-story-abandoned');
    const story = await cardWithPrs(s, [12], 'story');
    await receiptFor(s, story.id);
    await closeUnmerged(story.identifier, 12);

    // No child is open, so a story that delivered NOTHING would be asked here. This one
    // delivered code that was closed without merging: its video is evidence for nothing landed.
    for (const status of ['in_progress', 'in_review']) {
      await adminDb.workItem.update({ where: { id: story.id }, data: { status } });
      const set = await inTx(s, async (tx) => gateSetFor(await cardRow(s, story.id), tx));
      expect(set.awaited).toEqual([]);
      expect(set.ownsNoLinkedPullRequest).toBe(true);
    }
  });

  it('a STORY RUN with a current receipt is asked its acceptance question beside the merge question', async () => {
    const s = await makeScenario('loader-story');
    const story = await cardWithPrs(s, [11, 12], 'story');
    await receiptFor(s, story.id);
    await ci('success', 'sha-a', 11);
    await ci('success', 'sha-b', 12);
    expect(await statusOf(story.id)).toBe('in_review');

    await closeUnmerged(story.identifier, 12);

    const set = await inTx(s, async (tx) => gateSetFor(await cardRow(s, story.id), tx));
    expect(set.awaited.map((gate) => [gate.kind, gate.subjectVersion])).toEqual([
      [ACCEPTANCE, 'sha-a'],
      [MERGE, V11],
    ]);
    expect(set.primary).toBe(ACCEPTANCE);
    expect(await awaitedVersions(story.id, ACCEPTANCE)).toEqual(['sha-a']);
    expect(await awaitedVersions(story.id, MERGE)).toEqual([V11]);
  });
});

describe('every reader names the same set', () => {
  it('the own set, both gate handlers’ subjects and the review version leave the abandoned member out', async () => {
    const { s, item } = await reviewedOverBoth('readers');
    await closeUnmerged(item.identifier, 12);
    const [gate] = await awaitingOf(item.id);

    await inTx(s, async (tx) => {
      const linked = await workItemDeliveryRepository.listByWorkItemWithChecks(item.id, tx);
      expect(linked.map((row) => row.pullRequest.number)).toEqual([11, 12]);

      const own = await listOwnDeliveriesWithChecks(item.id, tx);
      expect(own.map((row) => row.pullRequest.number)).toEqual([11]);
      expect(deliveriesVersion(own)).toBe(V11);

      const args = { gate: gate!, tx } as unknown as Parameters<
        typeof pullRequestApprovalGateHandler.subjectVersion
      >[0];
      expect(await pullRequestApprovalGateHandler.subjectVersion(args)).toBe(V11);
      expect(await agentReviewGateHandler.subjectVersion(args)).toBe(V11);
      expect(await ownDeliverySetVersion({ id: item.id, parentId: null }, s.workspace.id, tx)).toBe(
        V11,
      );

      // The batch form (the review state's read) answers the same members.
      const batch = await withoutAncestorDeliveriesForCards(s.workspace.id, linked, tx);
      expect(batch.map((row) => row.pullRequest.number)).toEqual([11]);
    });
  });

  it('a child keeps its own open member when its abandoned one sits beside the story’s pull request', async () => {
    const s = await makeScenario('readers-child');
    const story = await cardWithPrs(s, [20], 'story');
    const child = await cardWithPrs(s, [11, 12], 'task', story.id);
    // The child is linked to the story's branch as well; that one is the story's.
    await linkPrByIdentifier({
      identifier: child.identifier,
      owner: 'moooon',
      name: 'acme',
      number: 20,
      headRef: headRefOf(story.identifier, 20),
    });
    await closeUnmerged(child.identifier, 12);

    await inTx(s, async (tx) => {
      const linked = await workItemDeliveryRepository.listByWorkItemWithChecks(child.id, tx);
      const { own, ancestorOwned } = await withoutAncestorDeliveries(
        { id: child.id, parentId: story.id, workspaceId: s.workspace.id },
        linked,
        tx,
      );
      expect(own.map((row) => row.pullRequest.number)).toEqual([11]);
      expect(ancestorOwned).toBe(1);
    });
  });

  it('a card whose every pull request is abandoned has no review version at all', async () => {
    const s = await makeScenario('readers-none');
    const item = await cardWithPrs(s, [11]);
    await closeUnmerged(item.identifier, 11);

    await inTx(s, async (tx) => {
      expect(await listOwnDeliveriesWithChecks(item.id, tx)).toEqual([]);
      expect(
        await ownDeliverySetVersion({ id: item.id, parentId: null }, s.workspace.id, tx),
      ).toBeNull();
    });
  });
});

describe('the press merges the open member only', () => {
  it('approving the question merges #11 and never tries the closed #12', async () => {
    const { s, item } = await reviewedOverBoth('press');
    await closeUnmerged(item.identifier, 12);
    const [gate] = await awaitingOf(item.id);
    vi.spyOn(github, 'readChangeRequestMergeability').mockResolvedValue({
      mergeable: true,
      mergeableState: 'clean',
      headSha: null,
    });
    const host = vi
      .spyOn(github, 'mergeChangeRequest')
      .mockResolvedValue({ outcome: 'merged', commitSha: 'merge-11' });

    const result = await pullRequestMergeService.approveAndMerge(
      { stamp: DECIDED_WITHOUT_A_READER, gateId: gate!.id, source: 'ui' },
      s.ctx,
    );

    expect(result.approval.gate.state).toBe('approved');
    expect(result.members.map((member) => [member.subjectVersion, member.outcome])).toEqual([
      [V11, 'merged'],
    ]);
    expect(host.mock.calls.map(([args]) => args.number)).toEqual([11]);
    const closed = await adminDb.githubPullRequest.findFirstOrThrow({ where: { number: 12 } });
    expect(closed).toMatchObject({ state: 'closed', merged: false, mergeOutcomeRef: null });
  });
});

describe('reopening the closed pull request is a set change', () => {
  it('withdraws the question asked without it while the reopened member is not green', async () => {
    const { item } = await reviewedOverBoth('reopen');
    await closeUnmerged(item.identifier, 12);
    expect(await awaitedVersions(item.id)).toEqual([V11]);

    // Reopened at a commit CI has not spoken for: nothing can be asked yet.
    await pullRequest('reopened', item.identifier, 12, {
      head: { ref: headRefOf(item.identifier, 12), sha: 'sha-c' },
    });

    expect(await awaitingOf(item.id)).toEqual([]);
    expect(await history(item.id)).toEqual([
      ['superseded', 'member_closed'],
      ['superseded', 'set_changed'],
    ]);
  });

  it('reopened still green at its old head, the question comes back over both in the same delivery', async () => {
    const { item } = await reviewedOverBoth('reopen-green');
    await closeUnmerged(item.identifier, 12);

    await pullRequest('reopened', item.identifier, 12);

    expect(await history(item.id)).toEqual([
      ['superseded', 'member_closed'],
      ['superseded', 'set_changed'],
      ['awaiting', null],
    ]);
    expect(await awaitedVersions(item.id)).toEqual([BOTH]);

    // A new run on the reopened member takes the card out of review, as any head CI
    // has not spoken for does, and its green asks again over both.
    await ci(null, 'sha-c', 12, 'in_progress');
    expect(await statusOf(item.id)).toBe('implemented');
    expect(await awaitingOf(item.id)).toEqual([]);
    await ci('success', 'sha-c', 12);

    expect(await statusOf(item.id)).toBe('in_review');
    expect(await awaitedVersions(item.id)).toEqual([`${V11},moooon/acme#12@sha-c`]);
  });

  it('withdraws the review agent’s question with the same cause', async () => {
    const { item } = await reviewedOverBoth('reopen-review', { reviewAgent: true });
    await closeUnmerged(item.identifier, 12);
    expect(await awaitedVersions(item.id, REVIEW)).toEqual([V11]);

    await pullRequest('reopened', item.identifier, 12);

    expect(await history(item.id, REVIEW)).toEqual([
      ['superseded', 'member_closed'],
      ['superseded', 'set_changed'],
      ['awaiting', null],
    ]);
    expect(await awaitedVersions(item.id, REVIEW)).toEqual([BOTH]);
  });

  it('a redelivered reopen withdraws nothing: the question already names the current set', async () => {
    const { s, item } = await reviewedOverBoth('reopen-twice');
    await closeUnmerged(item.identifier, 12);
    await pullRequest('reopened', item.identifier, 12);
    const before = await history(item.id);
    const reopened = await adminDb.githubPullRequest.findFirstOrThrow({ where: { number: 12 } });

    const withdrawn = await inTx(s, (tx) =>
      withdrawPullRequestApprovalGatesOnReopen(reopened.id, tx),
    );

    expect(withdrawn).toBe(0);
    expect(await history(item.id)).toEqual(before);
  });

  it('a card asked nothing is left alone, and a pull request no card delivers withdraws nothing', async () => {
    const s = await makeScenario('reopen-none');
    const item = await cardWithPrs(s, [11, 12]);
    await closeUnmerged(item.identifier, 12);
    const closed = await adminDb.githubPullRequest.findFirstOrThrow({ where: { number: 12 } });

    expect(await inTx(s, (tx) => withdrawPullRequestApprovalGatesOnReopen(closed.id, tx))).toBe(0);
    expect(await gatesOf(item.id, MERGE)).toEqual([]);

    await adminDb.workItemDelivery.deleteMany({ where: { githubPullRequestId: closed.id } });
    expect(await inTx(s, (tx) => withdrawPullRequestApprovalGatesOnReopen(closed.id, tx))).toBe(0);
  });

  it('in an AUTO project a story run’s acceptance question, standing alone, is withdrawn with the set', async () => {
    const s = await makeScenario('reopen-auto', { auto: true });
    const story = await cardWithPrs(s, [11, 12], 'story');
    await receiptFor(s, story.id);
    await ci('success', 'sha-a', 11);
    await ci('success', 'sha-b', 12);
    await closeUnmerged(story.identifier, 12);
    // Hold the story in review, as a story run waiting on its video is.
    await adminDb.workItem.update({ where: { id: story.id }, data: { status: 'in_review' } });
    await inTx(s, async (tx) => {
      await approvalGateRepository.lockAwaitingByWorkItem(story.id, tx);
      await reconcileGatesFor(await cardRow(s, story.id), tx);
    });
    expect(await awaitedVersions(story.id, ACCEPTANCE)).toEqual(['sha-a']);
    expect(await gatesOf(story.id, MERGE)).toEqual([]);

    // Reopened at a commit with no verdict: the set the video is evidence for is not green.
    await pullRequest('reopened', story.identifier, 12, {
      head: { ref: headRefOf(story.identifier, 12), sha: 'sha-c' },
    });

    expect(await history(story.id, ACCEPTANCE)).toEqual([['superseded', 'set_changed']]);
  });
});

describe('a MERGED member with no recorded head is settled, and the question names the rest (MOTIR-13697)', () => {
  const heads = (number: number) =>
    adminDb.githubPullRequest.findFirstOrThrow({
      where: { number },
      select: { headSha: true, merged: true, checkRuns: { select: { id: true } } },
    });

  /** #12 merged with no head on record and no check rows; #11 open and green. */
  async function besideHeadlessMerge(slug: string, opts: { reviewAgent?: boolean } = {}) {
    const s = await makeScenario(slug, opts);
    const item = await cardWithPrs(s, [11, 12]);
    await pullRequest('closed', item.identifier, 12, { merged: true });
    expect(await heads(12)).toEqual({ headSha: null, merged: true, checkRuns: [] });
    await ci('success', 'sha-a', 11);
    expect(await statusOf(item.id)).toBe('in_review');
    return { s, item };
  }

  const verdictAt = (s: Scenario, identifier: string, verdict: 'approved' | 'changes_requested') =>
    reviewVerdictService.submit(
      s.project.id,
      identifier,
      {
        verdict,
        subjectVersion: V11,
        summaryMd: 'Read #11.',
        findingsMd: verdict === 'approved' ? null : 'Fix the null case.',
        checklist: [
          {
            key: null,
            criterion: 'It works',
            status: verdict === 'approved' ? 'met' : 'not_met',
            evidence: verdict === 'approved' ? 'export.test.ts' : null,
          },
        ],
        harness: 'test',
        model: 'test-model',
      },
      s.ctx,
    );

  it('REPRODUCTION — the merge question is asked with the review agent off, over the open member', async () => {
    const { s, item } = await besideHeadlessMerge('headless');

    expect(await awaitedVersions(item.id)).toEqual([V11]);
    const set = await inTx(s, async (tx) => gateSetFor(await cardRow(s, item.id), tx));
    expect(set.awaited).toEqual([{ kind: MERGE, subjectId: item.id, subjectVersion: V11 }]);
  });

  it('the review question is asked with it on; a pass at its version raises the merge question', async () => {
    const { s, item } = await besideHeadlessMerge('headless-review', { reviewAgent: true });
    expect(await awaitedVersions(item.id, REVIEW)).toEqual([V11]);
    expect(await awaitingOf(item.id, MERGE)).toEqual([]);

    const result = await verdictAt(s, item.identifier, 'approved');

    expect(result).toMatchObject({ outcome: 'decided', subjectVersion: V11 });
    expect(await history(item.id, REVIEW)).toEqual([['approved', null]]);
    expect(await awaitedVersions(item.id, MERGE)).toEqual([V11]);
  });

  it('a send-back at the version stands, and dismissing it asks the merge question', async () => {
    const { s, item } = await besideHeadlessMerge('headless-dismiss', { reviewAgent: true });
    await verdictAt(s, item.identifier, 'changes_requested');
    expect(await awaitingOf(item.id, MERGE)).toEqual([]);

    await reviewDismissalService.dismiss(
      s.project.id,
      item.identifier,
      { subjectVersion: V11, reasonMd: 'Not a defect.' },
      s.ctx,
    );

    expect(await awaitedVersions(item.id, MERGE)).toEqual([V11]);
  });

  it('the approval is accepted, not refused as out of date, and merges the open member only', async () => {
    const { s, item } = await besideHeadlessMerge('headless-press');
    const [gate] = await awaitingOf(item.id);
    vi.spyOn(github, 'readChangeRequestMergeability').mockResolvedValue({
      mergeable: true,
      mergeableState: 'clean',
      headSha: null,
    });
    const host = vi
      .spyOn(github, 'mergeChangeRequest')
      .mockResolvedValue({ outcome: 'merged', commitSha: 'merge-11' });

    const result = await pullRequestMergeService.approveAndMerge(
      { stamp: DECIDED_WITHOUT_A_READER, gateId: gate!.id, source: 'ui' },
      s.ctx,
    );

    expect(result.approval.gate).toMatchObject({ state: 'approved', subjectVersion: V11 });
    expect(result.members.map((member) => [member.subjectVersion, member.outcome])).toEqual([
      [V11, 'merged'],
    ]);
    expect(host.mock.calls.map(([args]) => args.number)).toEqual([11]);
  });

  it('every reader names the version the gate names', async () => {
    const { s, item } = await besideHeadlessMerge('headless-readers');
    const [gate] = await awaitingOf(item.id);

    await inTx(s, async (tx) => {
      const own = await listOwnDeliveriesWithChecks(item.id, tx);
      expect(own.map((row) => row.pullRequest.number)).toEqual([11, 12]);
      expect(deliveriesVersion(own)).toBe(V11);
      const args = { gate: gate!, tx } as unknown as Parameters<
        typeof pullRequestApprovalGateHandler.subjectVersion
      >[0];
      expect(await pullRequestApprovalGateHandler.subjectVersion(args)).toBe(V11);
      expect(await agentReviewGateHandler.subjectVersion(args)).toBe(V11);
      expect(await ownDeliverySetVersion({ id: item.id, parentId: null }, s.workspace.id, tx)).toBe(
        V11,
      );
      const states = await readReviewStates(s.project.id, [item.id], s.ctx, tx);
      expect(states.get(item.id)?.currentVersion).toBe(V11);
    });
  });

  it('a push to the open member withdraws the question and the next green asks at the new head', async () => {
    const { item } = await besideHeadlessMerge('headless-push');

    await ci(null, 'sha-c', 11, 'in_progress');
    expect(await history(item.id)).toEqual([['superseded', 'head_moved']]);
    await ci('success', 'sha-c', 11);

    expect(await awaitedVersions(item.id)).toEqual(['moooon/acme#11@sha-c']);
  });

  it('a later delivery that records the merged head re-asks at the full version, so the question stays decidable', async () => {
    const { s, item } = await besideHeadlessMerge('headless-filled', { reviewAgent: true });

    await pullRequest('closed', item.identifier, 12, {
      merged: true,
      head: { ref: headRefOf(item.identifier, 12), sha: 'sha-b' },
    });

    expect(await heads(12)).toMatchObject({ headSha: 'sha-b' });
    expect(await awaitedVersions(item.id, REVIEW)).toEqual([BOTH]);
    await inTx(s, async (tx) =>
      expect(deliveriesVersion(await listOwnDeliveriesWithChecks(item.id, tx))).toBe(BOTH),
    );
  });

  it('an OPEN member with no known head still keeps the question from being asked', async () => {
    const s = await makeScenario('headless-open');
    const item = await cardWithPrs(s, [11, 12]);
    await ci('success', 'sha-a', 11);
    // Force the card into review: only the unknown head is left to hold the question.
    await adminDb.workItem.update({ where: { id: item.id }, data: { status: 'in_review' } });

    const set = await inTx(s, async (tx) => gateSetFor(await cardRow(s, item.id), tx));

    expect(await heads(12)).toEqual({ headSha: null, merged: false, checkRuns: [] });
    expect(set.awaited).toEqual([]);
    await inTx(s, async (tx) =>
      expect(deliveriesVersion(await listOwnDeliveriesWithChecks(item.id, tx))).toBeNull(),
    );
  });

  it('a merged member WITH a known head stays in the version', async () => {
    const { item } = await reviewedOverBoth('headed-merge');
    await pullRequest('closed', item.identifier, 12, { merged: true });

    expect(await awaitedVersions(item.id)).toEqual([BOTH]);
  });
});
