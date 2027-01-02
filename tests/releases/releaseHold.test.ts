// MOTIR-13914 — a card held for its release stays at To Do until it is run again: who may move
// it, what ends the hold, and what its old pull request no longer does. Real Postgres; the one
// stub is the host's merge.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubPullRequest, GithubRepo, WorkItem } from '@/generated/prisma/client';
import { DECIDED_WITHOUT_A_READER } from '@/lib/approvalGates/stamp';
import { db } from '@/lib/db';
import { getGitProvider } from '@/lib/git';
import type { GitProvider } from '@/lib/git/provider';
import { heldMoveFor, isStillOldWork, oldHeadOf } from '@/lib/releases/releaseHold';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { approvalGatesService } from '@/lib/services/approvalGatesService';
import { automationEngineService } from '@/lib/services/automationEngineService';
import { automationRulesService } from '@/lib/services/automationRulesService';
import { boardsService } from '@/lib/services/boardsService';
import { dispatchRunService } from '@/lib/services/dispatchRunService';
import { childStatusCascadeService } from '@/lib/services/childStatusCascadeService';
import { promoteDeliveredCardsOnGreen, promoteIfCiAlreadyGreen } from '@/lib/services/ciPromotion';
import { githubPullRequestService } from '@/lib/services/githubPullRequestService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { queueExitCardMoves, settleUnlandedOutcome } from '@/lib/services/mergeQueueExitService';
import { parentStatusRollupService } from '@/lib/services/parentStatusRollupService';
import { pullRequestAutoMergeService } from '@/lib/services/pullRequestAutoMergeService';
import { pullRequestMergeService } from '@/lib/services/pullRequestMergeService';
import { releaseHoldsOn } from '@/lib/services/releaseHold';
import { scopeClaimService } from '@/lib/services/scopeClaimService';
import { workItemsService } from '@/lib/services/workItemsService';
import { ReleaseHeldError } from '@/lib/workItems/errors';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { runTransitionStatus } from '@/lib/mcp/tools/transitionStatus';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  aCard,
  aGate,
  aRelease,
  cardRow,
  liveProject,
  putInto,
  type LiveProject,
} from '../helpers/releaseCardFixtures';
import { connectRepairRepo, deliveredPr } from '../helpers/repairFixtures';

const github = getGitProvider('github') as Required<GitProvider>;
const NEW_HEAD = 'd'.repeat(40);

beforeEach(async () => {
  await truncateAuthTables(adminDb);
  vi.spyOn(github, 'readChangeRequestMergeability').mockResolvedValue({
    mergeable: true,
    mergeableState: 'clean',
    headSha: null,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const hostMerges = () =>
  vi
    .spyOn(github, 'mergeChangeRequest')
    .mockResolvedValue({ outcome: 'merged', commitSha: 'merged-sha' });

/** Green, and known not to be a draft: what takes even a To Do card to review. */
async function greenPr(p: LiveProject, card: WorkItem, repo: GithubRepo, headRef = 'run/old') {
  const { id } = await deliveredPr(p, card.id, repo, { headRef, checks: { Vitest: 'success' } });
  return adminDb.githubPullRequest.update({ where: { id }, data: { draft: false } });
}
const alsoDelivers = (p: LiveProject, pr: GithubPullRequest, card: WorkItem) =>
  adminDb.workItemDelivery.create({
    data: {
      workspaceId: p.workspaceId,
      workItemId: card.id,
      githubPullRequestId: pr.id,
      repoId: pr.repoId,
    },
  });
const green = (p: LiveProject, pr: GithubPullRequest) =>
  promoteDeliveredCardsOnGreen({
    changeRequestId: pr.id,
    workspaceId: p.workspaceId,
    actorUserId: p.ownerId,
  });
async function pushed(pr: GithubPullRequest, headSha = NEW_HEAD) {
  await adminDb.githubPullRequest.update({ where: { id: pr.id }, data: { headSha } });
  await adminDb.githubCheckRun.create({
    data: { pullRequestId: pr.id, commitSha: headSha, checkName: 'Vitest', conclusion: 'success' },
  });
}
const mode = (p: LiveProject, prMergeMode: 'manual' | 'auto') =>
  adminDb.project.update({
    where: { id: p.projectId },
    data: { prMergeMode, prMergeModeDecidedAt: new Date() },
  });
const awaiting = async (card: WorkItem) =>
  (await adminDb.approvalGate.findMany({ where: { workItemId: card.id, state: 'awaiting' } })).map(
    (gate) => gate.kind,
  );
const holdOf = async (card: WorkItem) => {
  const row = await cardRow(card.id);
  return { status: row.status, held: row.releaseHeldSince !== null, old: row.releaseOldHeads };
};
const HELD = { status: 'todo', held: true, old: [] };

/** A card whose run delivered a green pull request, then put into a release. */
async function heldCard(p: LiveProject, over: Parameters<typeof aCard>[3] = {}) {
  await mode(p, 'manual');
  const repo = await connectRepairRepo(p, 'web');
  const card = await aCard(p, 'task', 'Started', { status: 'in_review', ...over });
  const pr = await greenPr(p, card, repo);
  await putInto(p, (await aRelease(p)).id, card);
  expect(await holdOf(card)).toEqual(HELD);
  return { repo, card, pr };
}

const claim = (p: LiveProject, card: WorkItem, ctx: ServiceContext = p.ctx) =>
  workItemsService.claimWorkItem(p.projectId, card.identifier, ctx);

/** One pull request event, as GitHub delivers it. */
async function hears(
  p: LiveProject,
  repo: GithubRepo,
  pr: GithubPullRequest,
  action: string,
  over: Record<string, unknown> = {},
) {
  return githubWebhookService.handleEvent('pull_request', {
    action,
    installation: {
      id: `inst-${p.workspaceId}`,
      account: { login: 'acme', type: 'Organization' },
    },
    repository: { id: repo.repoId },
    pull_request: {
      number: pr.number,
      state: 'open',
      merged: false,
      draft: false,
      title: pr.title,
      head: { ref: pr.headRef, sha: 'c'.repeat(40) },
      base: { ref: 'main' },
      user: { id: 4242 },
      ...over,
    },
  });
}

/** A hosted run on the card, and the context its own credential gives. */
async function hostedRun(p: LiveProject, card: WorkItem, startedAt: Date): Promise<ServiceContext> {
  const { run } = await dispatchRunService.open(
    {
      projectKey: p.projectIdentifier,
      command: 'run',
      reportedBy: 'cli',
      origin: 'hosted',
      model: 'a-model',
      cards: [{ key: card.identifier, disposition: 'queued' }],
    },
    p.ctx,
  );
  await adminDb.dispatchRun.update({ where: { id: run.id }, data: { startedAt } });
  return { ...p.ctx, tokenDispatchRunId: run.id };
}

describe('what a move does to a held card', () => {
  const move = (toStatusKey: string, toCategory: string, mover?: never) => ({
    toStatusKey,
    toCategory,
    cancels: toStatusKey === 'cancelled',
    mover,
  });
  it('tells a run, a person and a finished piece of work from a report of the old one', () => {
    for (const mover of ['run', 'person', 'completion'] as const)
      expect(heldMoveFor({ ...move('in_progress', 'in_progress'), mover })).toBe('end');
    for (const mover of ['agent', undefined] as const) {
      expect(heldMoveFor({ ...move('in_progress', 'in_progress'), mover })).toBe('refuse');
      expect(heldMoveFor({ ...move('done', 'done'), mover })).toBe('refuse');
      expect(heldMoveFor({ ...move('cancelled', 'done'), mover })).toBe('end');
      for (const [key, category] of [
        ['planning', 'in_progress'],
        ['to_plan', 'in_progress'],
        ['blocked', 'todo'],
      ] as const)
        expect(heldMoveFor({ ...move(key, category), mover })).toBe('keep');
    }
    expect(heldMoveFor({ ...move('in_review', 'in_progress'), mover: 'follows' })).toBe('keep');
    expect(heldMoveFor({ ...move('done', 'done'), mover: 'follows' })).toBe('end');
  });
  it('counts a pull request as new once one of them moved on or was added', () => {
    const old = [oldHeadOf('a', 'x'), oldHeadOf('b', null)];
    const at = (id: string, headSha: string | null) => ({ id, headSha });
    expect(isStillOldWork([], [at('a', 'x')])).toBe(false);
    expect(isStillOldWork(old, [at('a', 'x'), at('b', null)])).toBe(true);
    expect(isStillOldWork(old, [at('a', 'x')])).toBe(true);
    expect(isStillOldWork(old, [at('a', 'y'), at('b', null)])).toBe(false);
    expect(isStillOldWork(old, [at('a', 'x'), at('c', 'x')])).toBe(false);
  });
});

describe('the old pull request', () => {
  it('moves a held card nowhere, whatever happens to it', async () => {
    const p = await liveProject();
    const { repo, card, pr } = await heldCard(p);
    await green(p, pr);
    expect(await promoteIfCiAlreadyGreen(card.id, p.ctx)).toBe(false);
    for (const action of ['opened', 'reopened', 'ready_for_review', 'edited'])
      await hears(p, repo, pr, action);
    await hears(p, repo, pr, 'synchronize', { head: { ref: pr.headRef, sha: NEW_HEAD } });
    await pushed(pr);
    await green(p, pr);
    await githubPullRequestService.linkPullRequestByCoordinates(
      {
        workItemId: card.id,
        projectId: p.projectId,
        owner: 'acme',
        name: 'web',
        number: pr.number,
        headRef: pr.headRef!,
        baseRef: 'main',
      } as never,
      p.ctx,
    );
    expect(await holdOf(card)).toEqual(HELD);
    await hears(p, repo, pr, 'closed', { state: 'closed' });
    expect(await holdOf(card)).toEqual(HELD);
    expect(await awaiting(card)).toEqual([]);
    expect(await adminDb.comment.count()).toBe(0);
  });

  it('completes the card when somebody merges it on the host, with no step from To Do', async () => {
    const p = await liveProject();
    const { repo, card, pr } = await heldCard(p);
    const done = await adminDb.workflowStatus.findFirstOrThrow({
      where: { projectId: p.projectId, key: 'done' },
    });
    const todo = await adminDb.workflowStatus.findFirstOrThrow({
      where: { projectId: p.projectId, key: 'todo' },
    });
    expect(
      await adminDb.workflowTransition.count({
        where: { fromStatusId: todo.id, toStatusId: done.id },
      }),
    ).toBe(0);
    await hears(p, repo, pr, 'closed', { state: 'closed', merged: true });
    expect(await holdOf(card)).toEqual({ status: 'done', held: false, old: [] });
  });

  it('leaves a card with a second open pull request held until that is merged too', async () => {
    const p = await liveProject();
    const { repo, card, pr } = await heldCard(p);
    const second = await greenPr(p, card, repo, 'run/second');
    await hears(p, repo, pr, 'closed', { state: 'closed', merged: true });
    expect(await holdOf(card)).toEqual(HELD);
    await hears(p, repo, second, 'closed', { state: 'closed', merged: true });
    expect((await holdOf(card)).status).toBe('done');
  });

  it('asks nobody about the other cards it delivers, and about those of a parent, until the hold ends', async () => {
    const p = await liveProject();
    await mode(p, 'manual');
    const repo = await connectRepairRepo(p, 'web');
    const story = await aCard(p, 'story', 'Story', { status: 'in_review' });
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id, status: 'done' });
    const held = await aCard(p, 'subtask', 'Held', { parentId: story.id, status: 'in_review' });
    const other = await aCard(p, 'task', 'Other', { status: 'implemented' });
    const pr = await greenPr(p, story, repo);
    await alsoDelivers(p, pr, other);
    await aGate(p, story.id, 'pull_request_approval');
    await putInto(p, (await aRelease(p)).id, held);
    await green(p, pr);
    expect((await cardRow(other.id)).status).toBe('implemented');
    expect([await awaiting(story), await awaiting(other)]).toEqual([[], []]);
    expect((await cardRow(child.id)).status).toBe('done');

    await workItemsService.updateStatus(held.id, 'cancelled', p.ctx, { mover: 'agent' });
    expect(await holdOf(held)).toEqual({ status: 'cancelled', held: false, old: [] });
    expect((await cardRow(other.id)).status).toBe('in_review');
    expect(await awaiting(other)).toEqual(['pull_request_approval']);
  });

  it('is asked about again when the one held card on it is archived', async () => {
    const p = await liveProject();
    const { card, pr } = await heldCard(p);
    const other = await aCard(p, 'task', 'Other', { status: 'implemented' });
    await alsoDelivers(p, pr, other);
    await workItemsService.archiveWorkItem(card.id, p.ctx);
    expect(await awaiting(other)).toEqual(['pull_request_approval']);
  });
});

describe('a report of the old work', () => {
  it('is refused with the card and the way out, and changes nothing', async () => {
    const p = await liveProject();
    const { card } = await heldCard(p);
    const before = { row: await cardRow(card.id), log: await adminDb.workItemRevision.count() };
    for (const status of ['in_progress', 'implemented', 'in_review', 'done']) {
      const answer = await runTransitionStatus({ key: card.identifier, status }, p.ctx);
      expect(answer.isError).toBe(true);
      expect(JSON.stringify(answer.content)).toMatch(
        new RegExp(`RELEASE_HELD: ${card.identifier} is waiting to be run again for its release`),
      );
    }
    await expect(
      workItemsService.markIntegrated(card.id, 'session/x', p.ctx),
    ).rejects.toMatchObject({ code: 'RELEASE_HELD', itemKey: card.identifier });
    expect({ row: await cardRow(card.id), log: await adminDb.workItemRevision.count() }).toEqual(
      before,
    );
  });

  it('may still cancel the card, and plan it, which keeps the hold', async () => {
    const p = await liveProject();
    const { card } = await heldCard(p);
    for (const status of ['planning', 'todo', 'to_plan', 'todo', 'blocked', 'todo']) {
      await workItemsService.updateStatus(card.id, status, p.ctx, { mover: 'agent' });
      expect(await holdOf(card)).toEqual({ ...HELD, status });
    }
    await workItemsService.updateStatus(card.id, 'cancelled', p.ctx, { mover: 'agent' });
    expect(await holdOf(card)).toEqual({ status: 'cancelled', held: false, old: [] });
  });

  it('closes out a session around it, unless the host merged the session', async () => {
    const p = await liveProject();
    const { card, pr } = await heldCard(p);
    const sibling = await aCard(p, 'task', 'Sibling', { status: 'in_review' });
    await adminDb.workItem.updateMany({
      where: { id: { in: [card.id, sibling.id] } },
      data: { sessionBranch: 'session/x' },
    });
    const { results } = await workItemsService.completeSession('session/x', p.ctx);
    expect(Object.fromEntries(results.map((r) => [r.key, r.outcome]))).toEqual({
      [card.identifier]: 'failed',
      [sibling.identifier]: 'completed',
    });
    await adminDb.githubPullRequest.update({
      where: { id: pr.id },
      data: { state: 'closed', merged: true },
    });
    await workItemsService.completeSession('session/x', p.ctx, undefined, 'completion');
    expect((await holdOf(card)).status).toBe('done');
  });

  it('by a rule is a run that did nothing, and no failure of the rule', async () => {
    const p = await liveProject();
    const { card } = await heldCard(p);
    const rule = await automationRulesService.create(
      p.projectIdentifier,
      {
        name: 'Start it',
        triggerType: 'created',
        triggerConfig: {},
        conditionFilterParam: null,
        actions: [{ type: 'transition', toStatusId: 'in_progress' }],
      },
      p.ctx,
    );
    const summary = await automationEngineService.runForEvent({
      trigger: 'created',
      workspaceId: p.workspaceId,
      projectId: p.projectId,
      workItemId: card.id,
      eventId: 'evt-held',
    });
    expect(summary).toMatchObject({ matched: 1, failed: 0, succeeded: 0, heldForRelease: 1 });
    const [run] = await adminDb.automationRuleExecution.findMany({ where: { ruleId: rule.id } });
    expect(run).toMatchObject({ status: 'held_for_release' });
    expect(run!.error).toMatch(/RELEASE_HELD/);
    expect(
      await adminDb.automationRule.findUniqueOrThrow({ where: { id: rule.id } }),
    ).toMatchObject({ consecutiveFailureCount: 0, enabled: true });
    expect(await holdOf(card)).toEqual(HELD);
  });
});

describe('a new run', () => {
  const OLD = (pr: GithubPullRequest) => [oldHeadOf(pr.id, 'c'.repeat(40))];

  // One database reset for each of the three ways.
  it(
    'ends the hold by key, as the next ready card, and as part of a parent',
    { timeout: 60_000 },
    async () => {
      for (const take of ['key', 'next', 'scope'] as const) {
        await truncateAuthTables(adminDb);
        const p = await liveProject();
        const story = await aCard(p, 'story', 'Story');
        const { card, pr } = await heldCard(p, { parentId: story.id });
        if (take === 'key')
          expect(await claim(p, card)).toMatchObject({
            outcome: 'claimed',
          });
        if (take === 'next') await workItemsService.claimNextReady(p.projectId, null, p.ctx);
        if (take === 'scope')
          expect(
            await scopeClaimService.claimScope(
              { kind: 'work_item', projectId: p.projectId, identifier: story.identifier },
              p.ctx,
            ),
          ).toMatchObject({ outcome: 'claimed' });
        expect(await holdOf(card)).toEqual({ status: 'in_progress', held: false, old: OLD(pr) });
      }
    },
  );

  it('is not the hosted run that was already under way', async () => {
    const p = await liveProject();
    const { card } = await heldCard(p);
    const before = await cardRow(card.id);
    const old = await hostedRun(p, card, new Date(Date.now() - 3_600_000));
    await expect(claim(p, card, old)).rejects.toBeInstanceOf(ReleaseHeldError);
    expect(await cardRow(card.id)).toEqual(before);
    const fresh = await hostedRun(p, card, new Date(Date.now() + 1000));
    expect(await claim(p, card, fresh)).toMatchObject({
      outcome: 'claimed',
    });
    expect((await holdOf(card)).held).toBe(false);
  });

  it('keeps what ended the hold when the old green cannot be asked again', async () => {
    const p = await liveProject();
    const { card } = await heldCard(p);
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi
      .spyOn(workItemDeliveryRepository, 'listOpenPullRequestsCarrying')
      .mockRejectedValueOnce(new Error('no answer'));
    await workItemsService.updateStatus(card.id, 'implemented', p.ctx, { mover: 'person' });
    await vi.waitFor(() => expect(said).toHaveBeenCalled());
    read.mockRestore();
    said.mockRestore();
    expect(await holdOf(card)).toMatchObject({ held: false, old: [] });
  });

  it('is not overtaken by the old green, which counts again after a new commit', async () => {
    const p = await liveProject();
    const { card, pr } = await heldCard(p);
    const other = await aCard(p, 'task', 'Other', { status: 'implemented' });
    await alsoDelivers(p, pr, other);
    await claim(p, card);
    await green(p, pr);
    expect((await cardRow(card.id)).status).toBe('in_progress');
    expect((await cardRow(other.id)).status).toBe('implemented');
    await pushed(pr);
    await green(p, pr);
    expect((await cardRow(card.id)).status).toBe('in_review');
    expect(await awaiting(card)).toEqual(['pull_request_approval']);
    expect(await awaiting(other)).toEqual(['pull_request_approval']);
  });

  it('lets the old green count once it links a pull request, or reports Implemented', async () => {
    const p = await liveProject();
    const { repo, card, pr } = await heldCard(p);
    await claim(p, card);
    const second = await greenPr(p, card, repo, 'run/new');
    await green(p, second);
    expect((await cardRow(card.id)).status).toBe('in_review');

    const q = await liveProject('BETA');
    const other = await heldCard(q);
    await claim(q, other.card);
    await workItemsService.updateStatus(other.card.id, 'implemented', q.ctx, { mover: 'agent' });
    expect(await holdOf(other.card)).toEqual({ status: 'in_review', held: false, old: [] });
    expect(pr.id).not.toBe(second.id);
  });

  it('comes first or second to a hold that is saved at the same moment, never both', async () => {
    const p = await liveProject();
    const repo = await connectRepairRepo(p, 'web');
    const release = await aRelease(p);
    for (let i = 0; i < 4; i++) {
      const card = await aCard(p, 'task', `Card ${i}`, { status: 'todo' });
      await greenPr(p, card, repo, `run/${i}`);
      await Promise.allSettled([putInto(p, release.id, card), claim(p, card)]);
      const { status, held } = await holdOf(card);
      expect(held).toBe(status === 'todo');
    }
  });
});

describe('a person', () => {
  it('ends the hold by moving the card on by hand, and keeps it by blocking it', async () => {
    const p = await liveProject();
    const { card, pr } = await heldCard(p);
    await workItemsService.updateStatus(card.id, 'blocked', p.ctx, { mover: 'person' });
    expect(await holdOf(card)).toEqual({ ...HELD, status: 'blocked' });
    await workItemsService.updateStatus(card.id, 'in_progress', p.ctx, { mover: 'person' });
    expect(await holdOf(card)).toMatchObject({ status: 'in_progress', held: false });
    await green(p, pr);
    expect((await cardRow(card.id)).status).toBe('in_progress');
    await workItemsService.updateStatus(card.id, 'implemented', p.ctx, { mover: 'person' });
    expect(await holdOf(card)).toEqual({ status: 'in_review', held: false, old: [] });
  });

  it('reporting Implemented a second time says that the work is the new one', async () => {
    const p = await liveProject();
    const { card } = await heldCard(p);
    await adminDb.workItem.update({
      where: { id: card.id },
      data: { status: 'implemented', releaseHeldSince: null, releaseOldHeads: ['x@y'] },
    });
    await workItemsService.updateStatus(card.id, 'implemented', p.ctx, { mover: 'agent' });
    expect((await cardRow(card.id)).releaseOldHeads).toEqual([]);
  });

  it('keeps the hold when they change the release, and when they clear it', async () => {
    const p = await liveProject();
    const { card } = await heldCard(p);
    await putInto(p, (await aRelease(p, '2.0')).id, card);
    expect(await holdOf(card)).toEqual(HELD);
    await putInto(p, null, card);
    expect(await holdOf(card)).toEqual(HELD);
  });
});

describe('a parent and its children', () => {
  it('completes a held child with the parent, and lets a held parent follow its children', async () => {
    const p = await liveProject();
    const story = await aCard(p, 'story', 'Story', { status: 'in_progress' });
    const { card } = await heldCard(p, { parentId: story.id });
    await adminDb.workItem.update({
      where: { id: story.id },
      data: { releaseHeldSince: new Date() },
    });
    const child = await aCard(p, 'subtask', 'Child', { parentId: card.id, status: 'in_progress' });
    await parentStatusRollupService.rollUpForChild(child.id, p.workspaceId);
    expect((await holdOf(card)).held).toBe(true);
    await adminDb.workItem.update({
      where: { id: story.id },
      data: { status: 'done', releaseHeldSince: null },
    });
    await childStatusCascadeService.cascadeToChildren(story.id, p.workspaceId, {
      fromStatusKey: 'in_progress',
      toStatusKey: 'done',
    });
    expect(await holdOf(card)).toEqual({ status: 'done', held: false, old: [] });
  });
});

describe('a merge by Motir', () => {
  const press = (p: LiveProject, gateId: string) =>
    pullRequestMergeService.approveAndMerge(
      { gateId, source: 'ui', stamp: DECIDED_WITHOUT_A_READER },
      p.ctx,
    );

  it('is refused at the press, which says that the release holds it, and decides nothing', async () => {
    const p = await liveProject();
    const merge = hostMerges();
    await mode(p, 'manual');
    const repo = await connectRepairRepo(p, 'web');
    const card = await aCard(p, 'task', 'Card', { status: 'in_review' });
    await greenPr(p, card, repo);
    const gate = await aGate(p, card.id, 'pull_request_approval');
    await putInto(p, (await aRelease(p)).id, card);
    await expect(press(p, gate.id)).rejects.toMatchObject({ tag: 'MERGE_HELD_FOR_RELEASE' });
    await expect(
      pullRequestMergeService.retryApproveAndMergeMember(
        {
          approvalGateId: gate.id,
          pullRequestId: 'any',
          source: 'ui',
          stamp: DECIDED_WITHOUT_A_READER,
        },
        p.ctx,
      ),
    ).rejects.toMatchObject({ tag: 'MERGE_HELD_FOR_RELEASE' });
    await claim(p, card);
    await expect(press(p, gate.id)).rejects.toMatchObject({ tag: 'APPROVAL_GATE_SUPERSEDED' });
    expect(merge).not.toHaveBeenCalled();
  });

  it('on a retry is refused while held, and while only the old work is there', async () => {
    const p = await liveProject();
    const merge = hostMerges();
    const { card, pr } = await heldCard(p);
    const gate = await aGate(
      p,
      card.id,
      'pull_request_approval',
      'approved',
      `acme/web#${pr.number}@${'c'.repeat(40)}`,
    );
    const retry = () =>
      pullRequestMergeService.retryApproveAndMergeMember(
        {
          approvalGateId: gate.id,
          pullRequestId: pr.id,
          source: 'ui',
          stamp: DECIDED_WITHOUT_A_READER,
        },
        p.ctx,
      );
    expect(await retry()).toMatchObject({
      outcome: 'refused',
      refusal: { tag: 'MERGE_HELD_FOR_RELEASE' },
    });
    await claim(p, card);
    expect(await retry()).toMatchObject({
      outcome: 'refused',
      refusal: { tag: 'MERGE_WORK_BEFORE_HOLD' },
    });
    expect(merge).not.toHaveBeenCalled();
  });

  it('is not started after a hold that was saved while the approval was carried out', async () => {
    const p = await liveProject();
    const merge = hostMerges();
    await mode(p, 'manual');
    const repo = await connectRepairRepo(p, 'web');
    const card = await aCard(p, 'task', 'Card', { status: 'in_review' });
    const pr = await greenPr(p, card, repo);
    const release = await aRelease(p);
    const gate = await aGate(
      p,
      card.id,
      'pull_request_approval',
      'awaiting',
      `acme/web#${pr.number}@${'c'.repeat(40)}`,
    );
    // The host is read before the decision, so the hold lands between the two checks.
    const original = approvalGatesService.decide.bind(approvalGatesService);
    vi.spyOn(approvalGatesService, 'decide').mockImplementation(async (...args) => {
      const decided = await original(...args);
      await putInto(p, release.id, card);
      return decided;
    });
    const { members } = await press(p, gate.id);
    expect(members).toMatchObject([
      { outcome: 'refused', refusal: { tag: 'MERGE_HELD_FOR_RELEASE' } },
    ]);
    expect(merge).not.toHaveBeenCalled();
    expect(await holdOf(card)).toEqual(HELD);
  });

  it('is not done automatically, and not by queueing it again', async () => {
    const p = await liveProject();
    const merge = hostMerges();
    const { card, pr } = await heldCard(p);
    await mode(p, 'auto');
    expect(
      await pullRequestAutoMergeService.mergeOnGreen(
        {
          workspaceId: p.workspaceId,
          workItemId: card.id,
          pullRequestId: pr.id,
          headSha: 'c'.repeat(40),
          actorUserId: p.ownerId,
        } as never,
        { finalAttempt: true },
      ),
    ).toEqual({ outcome: 'skipped', reason: 'release_held' });
    await adminDb.githubPullRequestQueueExit.create({
      data: {
        pullRequestId: pr.id,
        deliveryId: 'g-1',
        rawReason: 'CI_FAILURE',
        disposition: 'failure',
        headSha: 'c'.repeat(40),
        exitedAt: new Date(),
      } as never,
    });
    await expect(
      pullRequestMergeService.requeueAutoMember(
        { workItemId: card.id, pullRequestId: pr.id },
        p.ctx,
      ),
    ).rejects.toMatchObject({ tag: 'MERGE_HELD_FOR_RELEASE' });
    await green(p, pr);
    expect(
      await adminDb.jobEvent.count({ where: { name: 'pull-request/auto-merge.requested' } }),
    ).toBe(0);
    expect(merge).not.toHaveBeenCalled();
    expect(await adminDb.comment.count()).toBe(0);
  });

  it('reads one reason for each pull request, and a card that is held comes first', async () => {
    const p = await liveProject();
    const { repo, card, pr } = await heldCard(p);
    const other = await aCard(p, 'task', 'Other', { status: 'in_review' });
    const second = await greenPr(p, other, repo, 'run/second');
    await alsoDelivers(p, pr, other);
    await alsoDelivers(p, second, card);
    const reasons = async () =>
      adminDb.$transaction(async (tx) => {
        const holds = await releaseHoldsOn([pr.id, second.id], tx);
        return [pr, second].map((one) => holds.get(one.id)?.reason);
      });
    expect(await reasons()).toEqual(['held', 'held']);
    await claim(p, card);
    expect(await reasons()).toEqual(['old_work', 'old_work']);
    await putInto(p, (await aRelease(p, '9.0')).id, other, card);
    expect(await reasons()).toEqual(['held', 'held']);
    await claim(p, card);
    expect(await reasons()).toEqual(['held', 'held']);
    await claim(p, other);
    expect(await reasons()).toEqual(['old_work', 'old_work']);
  });

  it('carries on for a pull request that delivers no held card', async () => {
    const p = await liveProject();
    const merge = hostMerges();
    const { repo } = await heldCard(p);
    const free = await aCard(p, 'task', 'Free', { status: 'implemented' });
    const pr = await greenPr(p, free, repo, 'run/free');
    await green(p, pr);
    const [gate] = await adminDb.approvalGate.findMany({ where: { workItemId: free.id } });
    const { members } = await press(p, gate!.id);
    expect(members).toMatchObject([{ outcome: 'merged' }]);
    expect(merge).toHaveBeenCalledOnce();
  });

  it('that did not land does not take a held card back to review', async () => {
    const p = await liveProject();
    const { card } = await heldCard(p);
    const held = await cardRow(card.id);
    await withWorkspaceContext(p.ctx, async (tx) => {
      expect(await settleUnlandedOutcome(held, 'retryable', p.ctx, tx)).toEqual({
        transition: null,
        raised: false,
      });
      expect(
        await queueExitCardMoves.returnCard(
          { id: card.id, status: 'implemented' },
          'in_review',
          p.ctx,
          tx,
          {},
        ),
      ).toBeNull();
      expect([...(await releaseHoldsOn([], tx))]).toEqual([]);
    });
    expect(await holdOf(card)).toEqual(HELD);
  });
});

it('is taken up when a person drags the card on the board', async () => {
  const p = await liveProject();
  const { card } = await heldCard(p);
  const column = await adminDb.boardColumnStatus.findFirstOrThrow({
    where: { projectId: p.projectId, status: { key: 'in_progress' } },
  });
  await boardsService.moveCard(column.boardId, card.id, { toColumnId: column.columnId }, p.ctx);
  expect((await holdOf(card)).held).toBe(false);
});
