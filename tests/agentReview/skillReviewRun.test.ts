import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ReviewStartNotOfferedError } from '@/lib/agentReview/errors';
import { ownDeliverySetVersion } from '@/lib/agentReview/ownVersion';
import { reviewAgentNameOf } from '@/lib/agentReview/reviewAgentName';
import {
  gateIdOfReviewRunKey,
  reviewItemRunKeyPrefix,
  reviewPressKey,
  reviewRunKeyPrefix,
} from '@/lib/agentReview/reviewRunKey';
import { db } from '@/lib/db';
import { DispatchRunTokenOutOfScopeError } from '@/lib/dispatchRuns/errors';
import type { SubmitReviewVerdictInput } from '@/lib/dto/agentReview';
import { buildMcpServer } from '@/lib/mcp/registry';
import { AGENT_RUN_HEARTBEAT_LAPSE_MS } from '@/lib/runs/runLiveness';
import { agentReviewStartService } from '@/lib/services/agentReviewStartService';
import { agentReviewViewService } from '@/lib/services/agentReviewViewService';
import { approvalGatesService } from '@/lib/services/approvalGatesService';
import { dispatchRunService } from '@/lib/services/dispatchRunService';
import { dispatchRunSweepService } from '@/lib/services/dispatchRunSweepService';
import { reviewStateService } from '@/lib/services/reviewStateService';
import { reviewInMyAgentService } from '@/lib/services/reviewInMyAgentService';
import { reviewVerdictService } from '@/lib/services/reviewVerdictService';
import { skillReviewRunService } from '@/lib/services/skillReviewRunService';
import { workItemsService } from '@/lib/services/workItemsService';
import { GRANTABLE_PERMISSIONS } from '@/lib/tokens/grant';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { fx, otherMember, setUpHarness, tearDownHarness } from '../agentInstances/_harness';
import { adminDb } from '../helpers/adminDb';
import { truncateJobRuns } from '../helpers/db';
import {
  connectRepairRepo,
  deliveredPr,
  setStatus,
  throwawayRepoName,
} from '../helpers/repairFixtures';
import { randomToken } from '../helpers/random';
import { addToProjectAs } from '../helpers/workspaceRoleFixtures';

// THE REVIEW RUN THE `motir review` SKILL OPENS (MOTIR-13771; `approval-gates.md` §12.19,
// `agent-reported-runs.md` AMENDMENT 1) — through the assembled MCP server an agent meets,
// over the real services and database. What is asserted is what a person sees: the *Waiting
// on you* row reads *Reviewing* while the run is open, and *Review to run* again when it is
// over with no verdict. The cases a plausible wrong build passes are pinned hardest:
//
//   - a `completed` close must NOT name the reviewer as the card's implementer;
//   - the person's OTHER sessions must not keep a dead review alive;
//   - a verdict must end the run even when the agent does nothing after it;
//   - one person's two sessions are two reviews, and only one may run.

beforeEach(async () => {
  await setUpHarness();
  await truncateJobRuns();
});
afterEach(tearDownHarness);
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const HARNESS = 'Claude Code';

async function connect(ctx: ServiceContext = fx.ctx): Promise<Client> {
  const grant = [...GRANTABLE_PERMISSIONS];
  const server = buildMcpServer(
    () => ctx,
    () => grant,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'motir-review', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}
const text = (result: CallToolResult) => (result.content[0] as { text: string }).text;
function ok<T = Record<string, unknown>>(result: CallToolResult): T {
  expect(result.isError, text(result)).toBeFalsy();
  return result.structuredContent as T;
}

interface Started {
  outcome: string;
  runId: string;
  subjectVersion: string;
  gateId: string | null;
}
const start = (client: Client, key: string, requestKey = 'session-a', harness = HARNESS) =>
  call(client, 'start_review_run', { key, harness, model: 'a-model', requestKey });

/** An item in review, assigned to the owner, built by Codex, with one green pull request. */
async function reviewable(opts: { reviewOn?: boolean; parentId?: string } = {}) {
  const reviewOn = opts.reviewOn ?? true;
  const item = await workItemsService.createWorkItem(
    {
      projectId: fx.projectId,
      kind: opts.parentId ? 'subtask' : 'task',
      title: `review me ${randomToken(4)}`,
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
    },
    fx.ctx,
  );
  await setStatus(item.id, 'in_review');
  await adminDb.workItem.update({
    where: { id: item.id },
    data: {
      assigneeId: fx.ownerId,
      implementationSource: 'byok',
      implementationHarness: 'Codex',
      implementationModel: 'builder-model',
    },
  });
  const repo = await connectRepairRepo(fx, throwawayRepoName('web'));
  await deliveredPr(fx, item.id, repo, {
    headRef: `subtask/${item.identifier}`,
    checks: { Vitest: 'success' },
  });
  await adminDb.project.update({
    where: { id: fx.projectId },
    data: { reviewAgentEnabled: reviewOn },
  });
  const version = (await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
    ownDeliverySetVersion(item, fx.workspaceId, tx),
  ))!;
  const gate = reviewOn ? await awaitingGate(item.id, version) : null;
  return { item, version, gate };
}

const awaitingGate = (workItemId: string, subjectVersion: string) =>
  adminDb.approvalGate.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      workItemId,
      kind: 'agent_review',
      subjectId: workItemId,
      subjectVersion,
      state: 'awaiting',
    },
  });

const rowOf = async (workItemId: string, ctx: ServiceContext = fx.ctx) =>
  (await approvalGatesService.listReviewsToRun({ ...ctx, projectId: fx.projectId })).find(
    (r) => r.workItemId === workItemId,
  );
const runOf = (id: string) =>
  adminDb.dispatchRun.findUniqueOrThrow({
    where: { id },
    include: { cards: true, events: { orderBy: { seq: 'asc' } } },
  });
const cardOf = (id: string) =>
  adminDb.workItem.findUniqueOrThrow({
    where: { id },
    select: {
      status: true,
      assigneeId: true,
      implementationSource: true,
      implementationHarness: true,
      implementationModel: true,
    },
  });
const stateOf = (id: string) => reviewStateService.forCard(fx.projectId, id, fx.ctx);
const verdictOf = (
  subjectVersion: string,
  over: Partial<SubmitReviewVerdictInput> = {},
): SubmitReviewVerdictInput => ({
  verdict: 'approved',
  subjectVersion,
  summaryMd: 'Fine.',
  findingsMd: null,
  checklist: [],
  harness: HARNESS,
  model: 'a-model',
  ...over,
});

async function member(role: 'member' | 'viewer'): Promise<ServiceContext> {
  const ctx = await otherMember();
  await addToProjectAs({
    key: fx.projectIdentifier,
    actorUserId: fx.ownerId,
    ctx: fx.ctx,
    targetUserId: ctx.userId,
    role,
  });
  return { ...fx.ctx, userId: ctx.userId };
}

/** A review running in Motir's agent, keyed as its press keys it. */
const hostedReview = (item: { id: string; identifier: string }, key: string) =>
  adminDb.dispatchRun.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      command: 'review',
      origin: 'hosted',
      agent: 'opencode',
      idempotencyKey: key,
      createdById: fx.ownerId,
      cards: {
        create: {
          workspaceId: fx.workspaceId,
          workItemId: item.id,
          workItemKey: item.identifier,
          position: 0,
        },
      },
    },
  });

describe('a review starts', () => {
  it('the row reads Reviewing in the agent, and nothing on the card moves', async () => {
    const { item, version, gate } = await reviewable();
    await adminDb.approvalGate.update({
      where: { id: gate!.id },
      data: { reviewUnavailableReason: 'no_verdict' },
    });
    const before = await cardOf(item.id);
    expect((await rowOf(item.id))!.reviewing).toBeNull();

    const client = await connect();
    const result = await start(client, item.identifier);
    const opened = ok<Started>(result);
    expect(opened).toEqual({
      outcome: 'started',
      key: item.identifier,
      runId: expect.any(String),
      subjectVersion: version,
      gateId: gate!.id,
    });
    expect(text(result)).toContain('at least every 20 minutes');

    const run = await runOf(opened.runId);
    expect(run).toMatchObject({
      command: 'review',
      origin: 'local',
      reportedBy: 'agent',
      agent: HARNESS,
      model: 'a-model',
      status: 'running',
      createdById: fx.ownerId,
    });
    expect(run.lastHeartbeatAt).not.toBeNull();
    expect(gateIdOfReviewRunKey(run.idempotencyKey)).toBe(gate!.id);
    expect(run.cards).toHaveLength(1);
    expect(run.cards[0]).toMatchObject({ workItemId: item.id, disposition: 'running' });
    expect(run.cards[0]!.startedAt).not.toBeNull();
    expect(run.events.map((e) => [e.kind, e.reportedBy])).toEqual([['run_opened', 'agent']]);
    expect(run.events[0]!.data).toMatchObject({
      command: 'review',
      key: item.identifier,
      harness: HARNESS,
      gateId: gate!.id,
      subjectVersion: version,
    });

    expect((await rowOf(item.id))!.reviewing).toEqual({
      dispatchRunId: opened.runId,
      origin: 'local',
      label: expect.stringMatching(/^motir review · /),
      startedAt: run.startedAt.toISOString(),
      agentName: HARNESS,
      byViewer: true,
    });
    // The item page's review band names the same run, and the old reason is gone.
    expect(await agentReviewViewService.readForWorkItem(item.id, fx.ctx)).toMatchObject({
      reviewUnavailableReason: null,
      run: { id: opened.runId, status: 'running', origin: 'local', agentName: HARNESS },
    });
    expect(await cardOf(item.id)).toEqual(before);
  });

  it('with Review off, or before the review is asked, it opens under the item', async () => {
    const { item, version } = await reviewable({ reviewOn: false });
    const client = await connect();
    const off = ok<Started>(await start(client, item.identifier));
    expect(off.gateId).toBeNull();
    const run = await runOf(off.runId);
    expect(run.idempotencyKey!.startsWith(reviewItemRunKeyPrefix(item.id, version))).toBe(true);
    expect(run.events[0]!.data).toMatchObject({ gateId: null, subjectVersion: version });

    // A gate awaiting at another version is not the one this review answers.
    const { item: moved } = await reviewable({ reviewOn: false });
    await awaitingGate(moved.id, 'acme/web#1@old');
    expect(ok<Started>(await start(client, moved.identifier)).gateId).toBeNull();
  });

  it('with Review off, the item reads Reviewing across a push, until the run ends', async () => {
    const { item } = await reviewable({ reviewOn: false });
    const client = await connect();
    const { runId } = ok<Started>(await start(client, item.identifier));
    const reviewing = { state: 'in_flight', dispatchRunId: runId, agentName: HARNESS };
    expect((await stateOf(item.id))!.itemReviewRun).toMatchObject(reviewing);

    const { githubPullRequestId } = await adminDb.workItemDelivery.findFirstOrThrow({
      where: { workItemId: item.id },
    });
    await adminDb.githubPullRequest.update({
      where: { id: githubPullRequestId },
      data: { headSha: 'pushed-during-the-review' },
    });
    expect((await stateOf(item.id))!.itemReviewRun).toMatchObject(reviewing);

    // Ended with no verdict at the earlier commits, it says nothing about the new ones.
    ok(
      await call(client, 'close_work_item_run', { key: item.identifier, runId, outcome: 'halted' }),
    );
    expect((await stateOf(item.id))!.itemReviewRun).toBeNull();
  });

  it('a story’s children with their own pull requests each read Reviewing on their own', async () => {
    const story = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'story', title: 'a story' },
      fx.ctx,
    );
    const one = await reviewable({ parentId: story.id });
    const two = await reviewable({ parentId: story.id });
    const client = await connect();
    for (const { item } of [one, two]) {
      expect(ok<Started>(await start(client, item.identifier)).outcome).toBe('started');
    }
    expect((await rowOf(one.item.id))!.reviewing).not.toBeNull();
    await reviewVerdictService.submit(
      fx.projectId,
      one.item.identifier,
      verdictOf(one.version),
      fx.ctx,
    );
    expect(await rowOf(one.item.id)).toBeUndefined();
    expect((await rowOf(two.item.id))!.reviewing).not.toBeNull();
  });

  it('anyone who may submit a verdict starts it; a viewer and a run token do not', async () => {
    const { item } = await reviewable();
    const viewer = await connect(await member('viewer'));
    expect((await start(viewer, item.identifier)).isError).toBe(true);
    await expect(
      skillReviewRunService.start(
        fx.projectId,
        item.identifier,
        { harness: HARNESS, requestKey: 'k' },
        { ...fx.ctx, tokenDispatchRunId: 'run_other' },
      ),
    ).rejects.toBeInstanceOf(DispatchRunTokenOutOfScopeError);
    expect(await adminDb.dispatchRun.count()).toBe(0);

    const mate = await member('member');
    ok(await start(await connect(mate), item.identifier));
    expect((await rowOf(item.id))!.reviewing).toMatchObject({ byViewer: false });
    expect((await cardOf(item.id)).assigneeId).toBe(fx.ownerId);
  });

  it('refuses a card the verdict would be refused on, and opens nothing', async () => {
    const bare = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'task', title: 'no pull request' },
      fx.ctx,
    );
    const client = await connect();
    const nothing = await start(client, bare.identifier);
    expect(nothing.isError).toBe(true);
    expect(text(nothing)).toContain('REVIEW_NOTHING_TO_REVIEW');
    expect((await start(client, `${fx.projectIdentifier}-99999`)).isError).toBe(true);
    expect((await start(client, bare.identifier, 'has:colon')).isError).toBe(true);
    expect(await adminDb.dispatchRun.count()).toBe(0);
  });
});

describe('one review of a card at a time', () => {
  it('the same session gets its run back; another session of the same person is told', async () => {
    const { item } = await reviewable();
    const client = await connect();
    const first = ok<Started>(await start(client, item.identifier));
    const again = await start(client, item.identifier);
    expect(ok<Started>(again)).toMatchObject({ outcome: 'mine', runId: first.runId });
    expect(text(again)).toContain('Already yours');

    const other = await start(client, item.identifier, 'session-b');
    expect(ok(other)).toEqual({
      outcome: 'already_running',
      key: item.identifier,
      runId: null,
      running: {
        runId: first.runId,
        origin: 'local',
        agentName: HARNESS,
        startedByName: expect.any(String),
        byCaller: true,
        startedAt: expect.any(String),
      },
    });
    expect(text(other)).toContain(`being reviewed in ${HARNESS}, started by you`);
    expect(text(other)).toContain('close_work_item_run');
    expect(await adminDb.dispatchRun.count()).toBe(1);

    // Once it is closed, the same session may review again: a new run, not the old one.
    ok(
      await call(client, 'close_work_item_run', {
        key: item.identifier,
        runId: first.runId,
        outcome: 'halted',
      }),
    );
    const next = ok<Started>(await start(client, item.identifier));
    expect(next.outcome).toBe('started');
    expect(next.runId).not.toBe(first.runId);
  });

  it('names Motir’s agent, a My agents agent and a person whose account is gone', async () => {
    const { item, gate } = await reviewable();
    const client = await connect(await member('member'));
    const owner = await adminDb.user.findUniqueOrThrow({ where: { id: fx.ownerId } });
    const hosted = await hostedReview(item, reviewPressKey(gate!.id, 1));
    const inMotir = await start(client, item.identifier);
    expect(ok(inMotir)).toMatchObject({
      running: { origin: 'hosted', agentName: null, byCaller: false, startedByName: owner.name },
    });
    expect(text(inMotir)).toContain(`in Motir agent, started by ${owner.name}`);
    expect(text(inMotir)).not.toContain('close_work_item_run');

    await adminDb.dispatchRun.update({
      where: { id: hosted.id },
      data: { origin: 'local', agent: null, createdById: null },
    });
    expect(text(await start(client, item.identifier))).toContain('in an agent, started by someone');

    expect(
      reviewAgentNameOf({ origin: 'instance', agent: 'claude', agentInstance: { name: 'lap' } }),
    ).toBe('lap');
    expect(reviewAgentNameOf({ origin: 'instance', agent: 'claude', agentInstance: null })).toBe(
      null,
    );
  });

  it('neither start button opens a second review beside it, gate awaiting or raised later', async () => {
    const asked = await reviewable();
    const early = await reviewable({ reviewOn: false });
    const client = await connect();
    ok(await start(client, asked.item.identifier));
    ok(await start(client, early.item.identifier));
    // The review of `early` began before Motir asked for it.
    await adminDb.project.update({
      where: { id: fx.projectId },
      data: { reviewAgentEnabled: true },
    });
    await awaitingGate(early.item.id, early.version);

    for (const { item } of [asked, early]) {
      const row = (await rowOf(item.id))!.reviewing!;
      expect((await agentReviewViewService.readForWorkItem(item.id, fx.ctx))!.run).toMatchObject({
        id: row.dispatchRunId,
        status: 'running',
        origin: 'local',
        agentName: HARNESS,
      });
      // The card's own marker, on the board, the lists and the item header.
      expect(await stateOf(item.id)).toMatchObject({
        marker: { kind: 'agent_reviewing' },
        reviewToRun: null,
      });
      expect(await reviewInMyAgentService.readDoor(item.identifier, fx.ctx)).toMatchObject({
        offered: false,
        reason: 'review_in_flight',
      });
      await expect(
        reviewInMyAgentService.start(item.identifier, { agentInstanceId: 'any' }, fx.ctx),
      ).rejects.toMatchObject({ reason: 'review_in_flight' });
    }
    await expect(
      agentReviewStartService.startRequested({ workItemKey: asked.item.identifier }, fx.ctx),
    ).rejects.toBeInstanceOf(ReviewStartNotOfferedError);
    expect(await adminDb.dispatchRun.count()).toBe(2);
  });

  it('two sessions starting at once leave one review running', async () => {
    const { item } = await reviewable();
    const [a, b] = await Promise.all([connect(), connect()]);
    const outcomes = await Promise.all([
      start(a, item.identifier, 'one').then((r) => ok<Started>(r).outcome),
      start(b, item.identifier, 'two').then((r) => ok<Started>(r).outcome),
    ]);
    expect(outcomes.sort()).toEqual(['already_running', 'started']);
    expect(await adminDb.dispatchRun.count()).toBe(1);
  });
});

describe('a review reports itself', () => {
  it('by its run id only, with steps only', async () => {
    const { item } = await reviewable();
    const mate = await connect(await member('member'));
    const client = await connect();
    const { runId } = ok<Started>(await start(client, item.identifier));
    const report = (c: Client, args: Record<string, unknown>) =>
      call(c, 'report_action', { key: item.identifier, action: 'read the diff', ...args });

    expect(ok(await report(client, {}))).toMatchObject({ outcome: 'no_open_run' });
    expect(ok(await report(client, { runId }))).toMatchObject({
      outcome: 'reported',
      runId,
      runReportedBy: 'agent',
      accepted: 1,
    });
    const milestone = await report(client, {
      runId,
      events: [{ kind: 'card_settled', disposition: 'implemented' }],
    });
    expect(milestone.isError).toBe(true);
    expect(text(milestone)).toContain('This is a review run');

    // Somebody else's run, another card's run and an ended one are none of the caller's.
    expect(ok(await report(mate, { runId }))).toMatchObject({ outcome: 'no_open_run' });
    const { item: other } = await reviewable();
    expect(ok(await report(client, { key: other.identifier, runId }))).toMatchObject({
      outcome: 'no_open_run',
    });
    await call(client, 'close_work_item_run', {
      key: item.identifier,
      runId,
      outcome: 'interrupted',
    });
    const late = await report(client, { runId });
    expect(ok(late)).toMatchObject({ outcome: 'no_open_run' });
    expect(text(late)).toContain('start_review_run');
    // A run id alone is not a heartbeat of everything.
    expect((await call(client, 'report_action', { runId })).isError).toBe(true);
  });

  it('is kept alive by its own reports, and by no other call of its person', async () => {
    const { item, gate } = await reviewable();
    const client = await connect();
    const { runId } = ok<Started>(await start(client, item.identifier));
    const longAgo = new Date(Date.now() - AGENT_RUN_HEARTBEAT_LAPSE_MS - 60_000);
    const silence = () =>
      adminDb.dispatchRun.update({ where: { id: runId }, data: { lastHeartbeatAt: longAgo } });

    // Still working: one report and the review is not ended, however long it has run.
    await silence();
    await adminDb.dispatchRun.update({ where: { id: runId }, data: { startedAt: longAgo } });
    ok(await call(client, 'report_action', { key: item.identifier, runId, action: 'judge' }));
    await dispatchRunSweepService.reapLapsed();
    expect((await runOf(runId)).status).toBe('running');

    // Its session dies; the person's other session goes on calling Motir.
    await silence();
    const elsewhere = await connect();
    ok(await call(elsewhere, 'get_work_item', { key: item.identifier }));
    ok(await call(elsewhere, 'report_action', {}));
    expect(await dispatchRunService.heartbeatCallerRuns(fx.ctx, { reportedBy: null })).toBe(0);
    expect((await runOf(runId)).lastHeartbeatAt).toEqual(longAgo);

    await dispatchRunSweepService.reapLapsed();
    expect(await runOf(runId)).toMatchObject({
      status: 'timed_out',
      stopReason: 'abandoned',
      endedAt: longAgo,
    });
    expect((await rowOf(item.id))!.reviewing).toBeNull();
    const after = await adminDb.approvalGate.findUniqueOrThrow({ where: { id: gate!.id } });
    expect(after).toMatchObject({ state: 'awaiting', reviewUnavailableReason: null });
  });
});

describe('a review that ends with no verdict', () => {
  it('gives the row its start controls back, and names nobody as the implementer', async () => {
    for (const [outcome, status, disposition] of [
      ['halted', 'failed', 'failed'],
      ['interrupted', 'cancelled', 'failed'],
      ['completed', 'succeeded', 'implemented'],
    ] as const) {
      const { item, gate } = await reviewable();
      const before = await cardOf(item.id);
      const client = await connect();
      const { runId } = ok<Started>(await start(client, item.identifier));
      const refused = await call(client, 'close_work_item_run', {
        key: item.identifier,
        runId,
        outcome: 'gated',
      });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('AGENT_RUN_REPORT_INVALID');

      const closed = ok(
        await call(client, 'close_work_item_run', { key: item.identifier, runId, outcome }),
      );
      expect(closed).toMatchObject({ closed: true, status, stamped: [] });
      const run = await runOf(runId);
      expect(run.cards[0]).toMatchObject({ disposition });
      expect(run.events.at(-1)).toMatchObject({
        kind: 'run_closed',
        data: { stopReason: outcome },
      });
      expect(await cardOf(item.id)).toEqual(before);
      expect((await rowOf(item.id))!.reviewing).toBeNull();
      expect(
        await adminDb.approvalGate.findUniqueOrThrow({ where: { id: gate!.id } }),
      ).toMatchObject({ state: 'awaiting', reviewUnavailableReason: null });
    }
  });

  it('is cancelled when its gate is superseded, and a run already over is left alone', async () => {
    const { item, gate } = await reviewable();
    const client = await connect();
    const { runId } = ok<Started>(await start(client, item.identifier));
    expect(await agentReviewStartService.cancelRunsForGates(fx.workspaceId, [gate!.id])).toEqual([
      runId,
    ]);
    const run = await runOf(runId);
    expect(run).toMatchObject({ status: 'cancelled', stopReason: 'interrupted' });
    expect(run.events.at(-1)!.body).toContain('superseded before a verdict');

    const list = vi
      .spyOn(await repo(), 'listRunningByIdempotencyKeyPrefix')
      .mockResolvedValue([{ id: runId, origin: 'local' }]);
    await agentReviewStartService.cancelRunsForGates(fx.workspaceId, [gate!.id]);
    expect((await runOf(runId)).events).toHaveLength(run.events.length);
    // Any other failure is logged and never fails the runs left to cancel.
    list.mockResolvedValue([{ id: 'run_gone', origin: 'local' }]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await agentReviewStartService.cancelRunsForGates(fx.workspaceId, [gate!.id]);
    expect(logged).toHaveBeenCalledOnce();
  });
});

const repo = async () =>
  (await import('@/lib/repositories/dispatchRunRepository')).dispatchRunRepository;

describe('the verdict ends the review run', () => {
  it.each([true, false])('with Review on = %s', async (reviewOn) => {
    const { item, version, gate } = await reviewable({ reviewOn });
    const client = await connect();
    const { runId } = ok<Started>(await start(client, item.identifier));
    const before = await cardOf(item.id);
    const verdict = ok(
      await call(client, 'submit_review_verdict', {
        key: item.identifier,
        verdict: 'approved',
        subjectVersion: version,
        harness: HARNESS,
        model: 'a-model',
      }),
    );
    expect(verdict).toMatchObject({ outcome: reviewOn ? 'decided' : 'recorded' });

    const run = await runOf(runId);
    expect(run).toMatchObject({ status: 'succeeded', stopReason: 'completed' });
    expect(run.cards[0]).toMatchObject({ disposition: 'implemented' });
    expect(run.events.map((e) => e.kind)).toEqual(['run_opened', 'review_verdict', 'run_closed']);
    expect(run.events[1]!.data).toEqual({
      verdict: 'pass',
      subjectVersion: version,
      outcome: reviewOn ? 'decided' : 'recorded',
      gateId: gate?.id ?? null,
      summaryMd: null,
    });
    expect(await rowOf(item.id)).toBeUndefined();
    expect(await cardOf(item.id)).toEqual(before);
    // A skill that closes it anyway is answered as it stands.
    expect(
      ok(
        await call(client, 'close_work_item_run', {
          key: item.identifier,
          runId,
          outcome: 'completed',
        }),
      ),
    ).toMatchObject({ alreadyClosed: true, stopReason: 'completed' });
  });

  it('a send-back ends it too', async () => {
    const { item, version } = await reviewable();
    const { runId } = ok<Started>(await start(await connect(), item.identifier));
    await reviewVerdictService.submit(
      fx.projectId,
      item.identifier,
      verdictOf(version, { verdict: 'changes_requested', findingsMd: 'major: broken' }),
      fx.ctx,
    );
    expect(await runOf(runId)).toMatchObject({ status: 'succeeded' });
  });

  it('a late verdict leaves it open, to be reviewed again', async () => {
    const { item } = await reviewable();
    const { runId } = ok<Started>(await start(await connect(), item.identifier));
    await expect(
      reviewVerdictService.submit(
        fx.projectId,
        item.identifier,
        verdictOf('acme/web#1@old'),
        fx.ctx,
      ),
    ).rejects.toMatchObject({ code: 'REVIEW_VERDICT_LATE' });
    expect((await runOf(runId)).status).toBe('running');
  });

  it('another person’s verdict cancels it, and a verdict with no run is stored as before', async () => {
    const { item, version, gate } = await reviewable();
    const { runId } = ok<Started>(await start(await connect(), item.identifier));
    const run = await runOf(runId);
    expect(run.idempotencyKey!.startsWith(reviewRunKeyPrefix(gate!.id))).toBe(true);
    const mate = await member('member');
    expect(
      await reviewVerdictService.submit(fx.projectId, item.identifier, verdictOf(version), mate),
    ).toMatchObject({ outcome: 'decided' });
    expect(await runOf(runId)).toMatchObject({ status: 'cancelled' });
  });
});
