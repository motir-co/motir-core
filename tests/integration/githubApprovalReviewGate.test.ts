import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { getGitProvider } from '@/lib/git';
import type { GitProvider } from '@/lib/git/provider';
import * as mergeService from '@/lib/services/pullRequestMergeService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import {
  ApprovalGateAlreadyDecidedError,
  ApprovalGateSupersededError,
} from '@/lib/approvalGates/errors';
import { approvalGatesService } from '@/lib/services/approvalGatesService';
import { evaluateForWorkItem } from '@/lib/services/pullRequestReviewSync';
import { githubBranchApprovalService } from '@/lib/services/githubBranchApprovalService';
import { reviewStateService } from '@/lib/services/reviewStateService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { workItemsService } from '@/lib/services/workItemsService';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { linkPrByIdentifier } from '../helpers/prLink';

// A GITHUB APPROVAL ANSWERS THE REVIEW (MOTIR-13013; `approval-gates.md` §12.2, §12.15).
//
// With Review on, a green card waits on an `agent_review` gate. Through the REAL webhook door
// and the REAL CI-green promotion on a real Postgres: enough counting approvals — the number
// the repository's branch requires — answer that gate under `github_review`, name every
// reviewer, and raise the approve-and-merge question the way a passed review raises it. An
// approval never merges. Only the host is stubbed.

const KIND = 'pull_request_approval' as const;
const REVIEW = 'agent_review' as const;
const PASSWORD = 'hunter2hunter2';
const INSTALLATION_ID = 'inst-13013';
const REPO_PROVIDER_ID = '7713';
const github = getGitProvider('github') as Required<GitProvider>;

let deliverySeq = 0;
let reviewSeq = 0;

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "approval_gate" RESTART IDENTITY CASCADE');
  _resetInstallationTokenCache();
  vi.restoreAllMocks();
  // The permission read — the one host call the RECORDING path makes.
  vi.spyOn(github, 'getRepositoryPermission').mockResolvedValue('write');
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const INSTALLATION = { id: INSTALLATION_ID, account: { login: 'moooon', type: 'Organization' } };

async function scenario(email: string) {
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
  // `manual` — in `auto` no gate is raised at all, so there is no synced decision to make.
  await adminDb.project.update({
    where: { id: project.id },
    data: { prMergeMode: 'manual', reviewAgentEnabled: true },
  });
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
  return { user, workspace, project, ctx: { userId: user.id, workspaceId: workspace.id } };
}

type Scenario = Awaited<ReturnType<typeof scenario>>;

async function openLinked(identifier: string, number: number) {
  const headRef = `parent/${identifier}-work`;
  await linkPrByIdentifier({ identifier, owner: 'moooon', name: 'acme', number, headRef });
  await githubWebhookService.handleEvent('pull_request', {
    action: 'opened',
    installation: INSTALLATION,
    repository: { id: Number(REPO_PROVIDER_ID) },
    pull_request: {
      number,
      state: 'open',
      merged: false,
      title: `Change #${number}`,
      head: { ref: headRef },
      base: { ref: 'main' },
      user: { id: 4242 },
    },
  });
}

/** CI goes green on one pull request — what RAISES the gate, through the real promotion. */
const ci = (number: number, headSha: string) =>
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

/** A card delivering #11. `green` drives the real CI promotion that raises the gate. */
async function card(s: Scenario, opts: { green?: boolean } = {}) {
  const item = await workItemsService.createWorkItem(
    { projectId: s.project.id, kind: 'task', title: 'Throttle the public API' },
    s.ctx,
  );
  await workItemsService.updateStatus(item.id, 'in_progress', s.ctx);
  await openLinked(item.identifier, 11);
  if (opts.green !== false) await ci(11, 'sha-a');
  return item;
}

function reviewBody(o: {
  number: number;
  commitSha: string;
  state?: 'approved' | 'changes_requested';
  login?: string;
  userId?: number;
  reviewId?: number;
}): Record<string, unknown> {
  const file = join(process.cwd(), 'tests/fixtures/github/pull-request-review');
  const base = JSON.parse(readFileSync(join(file, 'submitted-approved.json'), 'utf8')) as {
    payload: Record<string, unknown>;
  };
  const body = structuredClone(base.payload);
  reviewSeq += 1;
  return {
    ...body,
    review: {
      ...(body['review'] as Record<string, unknown>),
      id: o.reviewId ?? 900000 + reviewSeq,
      state: o.state ?? 'approved',
      commit_id: o.commitSha,
      user: { login: o.login ?? 'ada-l', id: o.userId ?? 4242, type: 'User' },
    },
    pull_request: {
      ...(body['pull_request'] as Record<string, unknown>),
      number: o.number,
      head: { ref: 'parent/ACME-1-work', sha: o.commitSha },
    },
    installation: { id: INSTALLATION_ID },
    repository: {
      id: Number(REPO_PROVIDER_ID),
      name: 'acme',
      full_name: 'moooon/acme',
      owner: { login: 'moooon', id: 55, type: 'Organization' },
    },
  };
}

const review = (o: Parameters<typeof reviewBody>[0]) => {
  deliverySeq += 1;
  return githubWebhookService.handleEvent(
    'pull_request_review',
    reviewBody(o),
    `gate-d-${deliverySeq}`,
  );
};

const statusOf = async (id: string) =>
  (await adminDb.workItem.findUniqueOrThrow({ where: { id } })).status;

const gateOf = (workItemId: string, kind: typeof KIND | typeof REVIEW) =>
  adminDb.approvalGate.findFirst({ where: { workItemId, kind }, orderBy: { createdAt: 'desc' } });

/** What GitHub requires into `main` — a stored row, as MOTIR-13012's read writes it. */
async function requireApprovals(workspaceId: string, state: 'required' | 'none', count?: number) {
  const repo = await adminDb.githubRepo.findFirstOrThrow({ where: { workspaceId } });
  const data = {
    workspaceId,
    repoId: repo.id,
    branch: 'main',
    state,
    requiredCount: count ?? null,
    readAt: new Date(),
    attemptedAt: new Date(),
  };
  await adminDb.githubBranchApprovalRule.upsert({
    where: { repoId_branch: { repoId: repo.id, branch: 'main' } },
    create: data,
    update: data,
  });
  return { repoId: repo.id, branch: 'main' };
}

const reviewStateOf = async (s: Scenario, id: string) =>
  (await reviewStateService.forCard(s.project.id, id, s.ctx))!;

describe('a GitHub approval answers the review (MOTIR-13013)', () => {
  it('waits for the number the repository requires, then answers the review and asks for the merge', async () => {
    const s = await scenario('review-answer@example.com');
    await requireApprovals(s.workspace.id, 'required', 2);
    const item = await card(s);
    expect((await gateOf(item.id, REVIEW))?.state).toBe('awaiting');
    expect(await gateOf(item.id, KIND)).toBeNull();
    const merge = vi.spyOn(mergeService, 'mergeApprovedSetMembers');

    const first = await review({ number: 11, commitSha: 'sha-a' });
    expect(first).toMatchObject({ outcome: 'pending' });
    expect((await gateOf(item.id, REVIEW))?.state).toBe('awaiting');
    // The review state says how many it has and how many are required, and is not reviewed.
    const partial = await reviewStateOf(s, item.id);
    expect(partial.reviewedBy).toBeNull();
    expect(partial.githubReview?.members).toEqual([
      expect.objectContaining({ number: 11, required: 2, enough: false }),
    ]);
    expect(partial.githubReview?.members[0]!.approvals).toHaveLength(1);
    expect(partial.marker?.kind).toBe('waiting_for_review');

    // The same person approving again counts once.
    await review({ number: 11, commitSha: 'sha-a' });
    expect((await gateOf(item.id, REVIEW))?.state).toBe('awaiting');

    const second = await review({ number: 11, commitSha: 'sha-a', login: 'grace-h', userId: 9999 });
    expect(second).toMatchObject({ outcome: 'review_answered_on_github' });

    const answered = (await gateOf(item.id, REVIEW))!;
    expect(answered.state).toBe('approved');
    expect(answered.decidedUnderAuthority).toBe('github_review');
    expect(answered.decisionSource).toBe('github');
    expect(answered.noteMd).toContain('@ada-l');
    expect(answered.noteMd).toContain('@grace-h');
    expect(answered.noteMd).toContain('(2 of 2 required)');
    // The next question is asked as after any passed review — and a person answers it.
    const merging = (await gateOf(item.id, KIND))!;
    expect(merging.state).toBe('awaiting');
    expect(merging.subjectVersion).toBe(answered.subjectVersion);
    expect(merge).not.toHaveBeenCalled();
    expect(await statusOf(item.id)).toBe('in_review');

    const done = await reviewStateOf(s, item.id);
    expect(done.reviewedBy).toBe('github');
    expect(done.githubReview?.reviewers.map((r) => r.login).sort()).toEqual(['ada-l', 'grace-h']);
    expect(done.marker).toBeNull();
  });

  it('counts approvals given before CI was green once the review is asked for', async () => {
    const s = await scenario('review-before-green@example.com');
    await requireApprovals(s.workspace.id, 'none');
    const item = await card(s, { green: false });
    expect(await gateOf(item.id, REVIEW)).toBeNull();
    await review({ number: 11, commitSha: 'sha-a' });
    await ci(11, 'sha-a');
    expect((await gateOf(item.id, REVIEW))?.state).toBe('approved');
    expect((await gateOf(item.id, KIND))?.state).toBe('awaiting');
  });

  it('needs one approval where the number was never read, and none is never enough', async () => {
    const s = await scenario('review-unknown@example.com');
    const item = await card(s);
    expect((await gateOf(item.id, REVIEW))?.state).toBe('awaiting');
    expect((await reviewStateOf(s, item.id)).reviewedBy).toBeNull();
    await review({ number: 11, commitSha: 'sha-a' });
    expect((await gateOf(item.id, REVIEW))?.state).toBe('approved');
  });

  it('follows a changed requirement without a new approval', async () => {
    const s = await scenario('review-rule-change@example.com');
    const ref = await requireApprovals(s.workspace.id, 'required', 3);
    const item = await card(s);
    await review({ number: 11, commitSha: 'sha-a' });
    await review({ number: 11, commitSha: 'sha-a', login: 'grace-h', userId: 9999 });
    expect((await gateOf(item.id, REVIEW))?.state).toBe('awaiting');
    expect((await reviewStateOf(s, item.id)).reviewedBy).toBeNull();

    await requireApprovals(s.workspace.id, 'required', 2);
    // The state follows at once; the gate is answered when the refresh sees the change.
    expect((await reviewStateOf(s, item.id)).reviewedBy).toBe('github');
    await githubBranchApprovalService.reevaluateReviews(s.workspace.id, ref);
    expect((await gateOf(item.id, REVIEW))?.state).toBe('approved');
  });

  it('is not answered while one reviewer requests changes, however many approved', async () => {
    const s = await scenario('review-changes@example.com');
    await requireApprovals(s.workspace.id, 'required', 2);
    const item = await card(s);
    await review({ number: 11, commitSha: 'sha-a', login: 'grace-h', userId: 9999 });
    await review({
      number: 11,
      commitSha: 'sha-a',
      state: 'changes_requested',
      login: 'cy',
      userId: 31,
    });
    await review({ number: 11, commitSha: 'sha-a' });
    expect((await gateOf(item.id, REVIEW))?.state).toBe('awaiting');
    const state = await reviewStateOf(s, item.id);
    expect(state.reviewedBy).toBeNull();
    expect(state.githubReview?.changesRequested).toBe(true);
  });

  it('reports a review somebody answered or withdrew first as an ordinary answer, and rethrows the rest', async () => {
    const s = await scenario('review-race@example.com');
    await requireApprovals(s.workspace.id, 'none');
    const item = await card(s, { green: true });
    // Stop the webhook's own evaluation from answering: hold the reviews back, then ask.
    const decide = vi.spyOn(approvalGatesService, 'decide');
    decide.mockRejectedValueOnce(
      new ApprovalGateAlreadyDecidedError('g', 'approved', null, new Date(), null),
    );
    await review({ number: 11, commitSha: 'sha-a' });
    decide.mockRejectedValueOnce(new ApprovalGateSupersededError('g', 'head_moved'));
    expect(await evaluateForWorkItem(item.id, s.workspace.id)).toMatchObject({
      outcome: 'superseded',
    });
    decide.mockRejectedValueOnce(new Error('boom'));
    await expect(evaluateForWorkItem(item.id, s.workspace.id)).rejects.toThrow('boom');
    // The review is still waiting: nothing was written by any of the three.
    expect((await gateOf(item.id, REVIEW))?.state).toBe('awaiting');
    decide.mockRestore();
    expect(await evaluateForWorkItem(item.id, s.workspace.id)).toMatchObject({
      outcome: 'review_answered_on_github',
    });
  });
});
