import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubPullRequestService } from '@/lib/services/githubPullRequestService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { commentsService } from '@/lib/services/commentsService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// MOTIR-13530 — THE CLOSE THAT LEAVES A CARD'S DELIVERY SET MERGED.
//
// A card delivered by two pull requests. One merges while the other is open: the
// delivery-set gate holds the card (MOTIR-3659). The other is then closed WITHOUT
// merging. A closed, unmerged pull request is abandoned — it is in no list of the
// shortfall (MOTIR-5004) — so every remaining member of the set has merged and the
// card's work is finished. The close used to pull the card back to In Progress
// instead, where nothing would move it again: no pull request was left to merge.
//
// Real Postgres, the real webhook service, the real link path — no mocks. Pinned:
//
//   1. Merge, then close the other → the card completes, as the merge of its last
//      member would have completed it.
//   2. ORDER-INDEPENDENCE. Close, then merge → the same status.
//   3. A card whose pull requests were ALL closed unmerged still goes back to In
//      Progress: nothing merged, so the work was abandoned.
//   4. The completion goes through the gates a merge passes: a member merged off
//      its trunk holds the card, a `deploy` card with no artifact evidence is held
//      and told why, and a container reached only through an inherited pull
//      request is held while its children are unbuilt.
//   5. Redelivering the close changes nothing.
//   6. PER CARD. One close can complete one card and abandon another.

const PASSWORD = 'hunter2hunter2';
const INSTALLATION_ID = 'inst-abandoned-last';

interface RepoSpec {
  name: string;
  providerRepoId: string;
  defaultBranch: string;
}

const CORE: RepoSpec = { name: 'motir-core', providerRepoId: '7401', defaultBranch: 'main' };
// A different default branch on purpose: each member is read against ITS trunk.
const AI: RepoSpec = { name: 'motir-ai', providerRepoId: '7402', defaultBranch: 'trunk' };

async function makeScenario(email: string, opts: { type?: 'deploy' } = {}) {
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
    repos: [CORE, AI].map((r) => ({
      providerRepoId: r.providerRepoId,
      owner: 'moooon',
      name: r.name,
      defaultBranch: r.defaultBranch,
      archived: false,
    })),
  });

  const item = await workItemsService.createWorkItem(
    {
      projectId: project.id,
      kind: 'task',
      title: 'A change delivered by two pull requests',
      ...(opts.type ? { type: opts.type } : {}),
    },
    ctx,
  );
  await workItemsService.updateStatus(item.id, 'in_progress', ctx);
  return { user, workspace, project, item, ctx };
}

type Scenario = Awaited<ReturnType<typeof makeScenario>>;

function prPayload(opts: {
  action: string;
  repo: RepoSpec;
  number: number;
  baseRef?: string;
  state?: 'open' | 'closed';
  merged?: boolean;
  mergedAt?: string;
}) {
  return {
    action: opts.action,
    installation: { id: INSTALLATION_ID, account: { login: 'moooon', type: 'Organization' } },
    repository: { id: Number(opts.repo.providerRepoId) },
    pull_request: {
      number: opts.number,
      state: opts.state ?? 'open',
      merged: opts.merged ?? false,
      merged_at: opts.mergedAt ?? null,
      // No key in the title or the head: only the explicit link associates it.
      title: 'Some change',
      head: { ref: `work/a-change-${opts.number}` },
      base: { ref: opts.baseRef ?? opts.repo.defaultBranch },
      user: { id: 4242 },
    },
  };
}

const open = (repo: RepoSpec, number: number) =>
  githubWebhookService.handleEvent('pull_request', prPayload({ action: 'opened', repo, number }));

const merge = (repo: RepoSpec, number: number, baseRef?: string) =>
  githubWebhookService.handleEvent(
    'pull_request',
    prPayload({
      action: 'closed',
      repo,
      number,
      baseRef,
      state: 'closed',
      merged: true,
      // The host's own merge time, which is what says whether the merge happened
      // while another pull request of the card was already linked.
      mergedAt: new Date().toISOString(),
    }),
  );

/** CLOSE a pull request WITHOUT merging it. */
const abandon = (repo: RepoSpec, number: number) =>
  githubWebhookService.handleEvent(
    'pull_request',
    prPayload({ action: 'closed', repo, number, state: 'closed', merged: false }),
  );

/** REOPEN a pull request that was closed without merging. */
const reopen = (repo: RepoSpec, number: number) =>
  githubWebhookService.handleEvent('pull_request', prPayload({ action: 'reopened', repo, number }));

/** Declare a delivery the way an agent does after opening the pull request. */
async function declare(s: Scenario, repo: RepoSpec, number: number, workItemId = s.item.id) {
  return githubPullRequestService.linkPullRequestByCoordinates(
    {
      workItemId,
      projectId: s.project.id,
      owner: 'moooon',
      name: repo.name,
      number,
      headRef: `work/a-change-${number}`,
      baseRef: repo.defaultBranch,
      title: 'Some change',
    },
    s.ctx,
  );
}

/** Open and link two pull requests on one card: CORE#11 and CORE#12. */
async function twoPullRequests(s: Scenario) {
  await open(CORE, 11);
  await open(CORE, 12);
  await declare(s, CORE, 11);
  await declare(s, CORE, 12);
}

async function statusOf(workItemId: string): Promise<string> {
  const row = await adminDb.workItem.findUnique({ where: { id: workItemId } });
  return row!.status;
}

async function commentBodies(workItemId: string): Promise<string[]> {
  const rows = await adminDb.comment.findMany({
    where: { workItemId },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((c) => c.bodyMd);
}

beforeEach(async () => {
  await truncateAuthTables();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a close that leaves every remaining pull request of the card merged', () => {
  it('COMPLETES the card when the other pull request merged first', async () => {
    const s = await makeScenario('merge-then-close@example.com');
    await twoPullRequests(s);
    expect(await statusOf(s.item.id)).toBe('implemented');

    const merged = await merge(CORE, 11);
    expect(merged).toMatchObject({ outcome: 'deferred_incomplete_delivery_set' });
    expect(await statusOf(s.item.id)).toBe('implemented');

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
  });

  it('is ORDER-INDEPENDENT — closing first and merging afterwards ends in the same status', async () => {
    const mergeFirst = await makeScenario('order-merge-first@example.com');
    await twoPullRequests(mergeFirst);
    await merge(CORE, 11);
    await abandon(CORE, 12);
    const afterMergeFirst = await statusOf(mergeFirst.item.id);

    await truncateAuthTables();
    const closeFirst = await makeScenario('order-close-first@example.com');
    await twoPullRequests(closeFirst);
    await abandon(CORE, 12);
    const merged = await merge(CORE, 11);

    expect(merged).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    expect(await statusOf(closeFirst.item.id)).toBe(afterMergeFirst);
    expect(afterMergeFirst).toBe('done');
  });

  it('completes a card held In Review exactly as it completes one at Implemented', async () => {
    const s = await makeScenario('in-review@example.com');
    await twoPullRequests(s);
    await workItemsService.updateStatus(s.item.id, 'in_review', s.ctx);
    await merge(CORE, 11);
    expect(await statusOf(s.item.id)).toBe('in_review');

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
  });

  it('completes across repositories, each member read against its own trunk', async () => {
    const s = await makeScenario('two-repositories@example.com');
    await open(AI, 2);
    await open(CORE, 12);
    await declare(s, AI, 2);
    await declare(s, CORE, 12);
    await merge(AI, 2);

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
  });

  it('changes nothing when the host redelivers the close', async () => {
    const s = await makeScenario('redelivered-close@example.com');
    await twoPullRequests(s);
    await merge(CORE, 11);
    await abandon(CORE, 12);

    const again = await abandon(CORE, 12);

    expect(again).toMatchObject({ outcome: 'noop', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
    // The merge's own hold note, and nothing from either close.
    expect(await commentBodies(s.item.id)).toHaveLength(1);
  });
});

describe('a merge that was never held for the closed pull request completes nothing', () => {
  it('sends a card that was completed, reopened, and whose FOLLOW-UP was closed back to In Progress', async () => {
    const s = await makeScenario('reopened-follow-up@example.com');
    await open(CORE, 11);
    await declare(s, CORE, 11);
    const merged = await merge(CORE, 11);
    expect(merged).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });

    // A person reopens the card: the work was not finished. A second attempt follows.
    await workItemsService.updateStatus(s.item.id, 'in_progress', s.ctx);
    await open(CORE, 12);
    await declare(s, CORE, 12);

    const closed = await abandon(CORE, 12);

    // #11 merged before #12 existed, so no merge was waiting on #12. The follow-up
    // was abandoned and nothing new shipped.
    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'in_progress' });
    expect(await statusOf(s.item.id)).toBe('in_progress');
  });

  it('does not complete on a merge that landed while the closed pull request was CLOSED', async () => {
    const s = await makeScenario('reopened-after-merge@example.com');
    await twoPullRequests(s);
    // #12 is closed first, so the merge of #11 completes the card with no hold at all.
    expect(await abandon(CORE, 12)).toMatchObject({ outcome: 'abandoned_member' });
    expect(await merge(CORE, 11)).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });

    // A person reopens the card, and #12 is reopened for the second attempt.
    await workItemsService.updateStatus(s.item.id, 'in_progress', s.ctx);
    await reopen(CORE, 12);

    const closed = await abandon(CORE, 12);

    // No merge ever waited for #12: #11 merged while it was closed.
    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'in_progress' });
    expect(await statusOf(s.item.id)).toBe('in_progress');
  });

  it('does not complete a second time on a held merge an earlier close already released', async () => {
    const s = await makeScenario('released-then-reopened@example.com');
    await twoPullRequests(s);
    await merge(CORE, 11);
    expect(await abandon(CORE, 12)).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });

    await workItemsService.updateStatus(s.item.id, 'in_progress', s.ctx);
    await reopen(CORE, 12);

    const closed = await abandon(CORE, 12);

    // The merge of #11 is older than this spell of #12, which it never waited for.
    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'in_progress' });
    expect(await statusOf(s.item.id)).toBe('in_progress');
  });

  it('does not complete on a merge whose time was never recorded', async () => {
    const s = await makeScenario('unknown-merge-time@example.com');
    await twoPullRequests(s);
    await merge(CORE, 11);
    // A row mirrored before merge times were captured: unknown is not "held".
    await adminDb.githubPullRequest.updateMany({
      where: { number: 11 },
      data: { mergedAt: null },
    });

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'in_progress' });
  });
});

describe('a close that leaves nothing merged still abandons the work', () => {
  it('sends a card whose ONLY pull request was closed unmerged back to In Progress', async () => {
    const s = await makeScenario('only-one-closed@example.com');
    await open(CORE, 11);
    await declare(s, CORE, 11);
    expect(await statusOf(s.item.id)).toBe('implemented');

    const closed = await abandon(CORE, 11);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'in_progress' });
    expect(await statusOf(s.item.id)).toBe('in_progress');
  });

  it('sends a card whose pull requests were ALL closed unmerged back to In Progress', async () => {
    const s = await makeScenario('both-closed@example.com');
    await twoPullRequests(s);
    // The first close leaves #12 open, so the card stays where it is (MOTIR-13527).
    const first = await abandon(CORE, 11);
    expect(first).toMatchObject({ outcome: 'abandoned_member' });
    expect(await statusOf(s.item.id)).toBe('implemented');

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'in_progress' });
    expect(await statusOf(s.item.id)).toBe('in_progress');
  });
});

describe('the completion passes the gates a merge passes', () => {
  it('HOLDS the card when the merged member never reached its trunk, and adds no second note', async () => {
    const s = await makeScenario('stranded-then-close@example.com');
    await open(AI, 2);
    await open(CORE, 12);
    await declare(s, AI, 2);
    await declare(s, CORE, 12);

    // Merged, but onto a side branch: the stranded-merge note is posted here.
    const merged = await merge(AI, 2, 'release/1.x');
    expect(merged).toMatchObject({ outcome: 'deferred_non_default_base' });
    const notesAfterMerge = await commentBodies(s.item.id);
    expect(notesAfterMerge).toHaveLength(1);

    const closed = await abandon(CORE, 12);

    // The work merged SOMEWHERE, so it was not abandoned — and it has not reached
    // the trunk, so it is not complete. The card stays where the merge left it.
    expect(closed).toMatchObject({ outcome: 'deferred_incomplete_delivery_set' });
    expect(await statusOf(s.item.id)).toBe('implemented');
    expect(await commentBodies(s.item.id)).toEqual(notesAfterMerge);
  });

  it('HOLDS a deploy card with no artifact evidence, and says the close — not a merge — raised it', async () => {
    const s = await makeScenario('deploy-no-evidence@example.com', { type: 'deploy' });
    await twoPullRequests(s);
    await merge(CORE, 11);

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'missing_artifact_evidence' });
    expect(await statusOf(s.item.id)).toBe('implemented');
    const notes = await commentBodies(s.item.id);
    const note = notes[notes.length - 1]!;
    expect(note).toContain('#12 was closed without merging');
    expect(note).toContain(
      '**Its last open pull request was closed, but this release recorded nothing**',
    );

    // Once per close: a redelivery re-decides the hold and posts nothing more.
    await abandon(CORE, 12);
    expect(await commentBodies(s.item.id)).toHaveLength(notes.length);
  });

  it('completes a deploy card once its artifact is recorded and the close is redelivered', async () => {
    const s = await makeScenario('deploy-with-evidence@example.com', { type: 'deploy' });
    await twoPullRequests(s);
    await merge(CORE, 11);
    await abandon(CORE, 12);
    expect(await statusOf(s.item.id)).toBe('implemented');

    await commentsService.addComment(
      s.item.id,
      { bodyMd: 'Released `ghcr.io/motir-co/acme@sha256:446c692d1f4a9b0c2e11` — release 18.' },
      s.ctx,
    );
    const again = await abandon(CORE, 12);

    expect(again).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
  });
});

describe('a hold raised by the close names the close, once', () => {
  it('an awaiting approval holds the card, and the note does not claim a merge', async () => {
    const s = await makeScenario('approval-waiting@example.com');
    await twoPullRequests(s);
    await merge(CORE, 11);
    await adminDb.approvalGate.create({
      data: {
        workspaceId: s.workspace.id,
        projectId: s.project.id,
        workItemId: s.item.id,
        kind: 'design_result',
        subjectId: `ev-${s.item.id}`,
        state: 'awaiting',
      },
    });

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'approval_pending' });
    expect(await statusOf(s.item.id)).toBe('implemented');
    const notes = await commentBodies(s.item.id);
    const note = notes[notes.length - 1]!;
    expect(note).toContain(
      '**Its last open pull request was closed, but an approval is still waiting**',
    );
    expect(note).toContain('#12 was closed without merging');
    expect(note).toContain('so the close does **not** move it');
    expect(note).not.toContain('#12 merged');
    expect(note).not.toContain('Merged, but');

    await abandon(CORE, 12);
    expect(await commentBodies(s.item.id)).toHaveLength(notes.length);
  });

  it('a transition that FAULTS fails the delivery and says how the close is replayed', async () => {
    const s = await makeScenario('close-faults@example.com');
    await twoPullRequests(s);
    await merge(CORE, 11);
    vi.spyOn(workItemsService, 'updateStatus').mockRejectedValue(new Error('pool exhausted'));

    await expect(abandon(CORE, 12)).rejects.toThrow(/pool exhausted/);

    // A redelivery that faults again still fails, and does not repeat the note.
    await expect(abandon(CORE, 12)).rejects.toThrow(/pool exhausted/);

    vi.restoreAllMocks();
    expect(await statusOf(s.item.id)).toBe('implemented');
    const notes = await commentBodies(s.item.id);
    expect(notes.filter((n) => n.includes('this item could not be moved'))).toHaveLength(1);
    const note = notes[notes.length - 1]!;
    expect(note).toContain(
      '**Its last open pull request was closed, but this item could not be moved**',
    );
    expect(note).toContain('#12 was closed without merging');
    expect(note).toContain('the close is redelivered from the provider');
    expect(note).toContain('pool exhausted');

    // The replay it names is what finishes the card.
    const replayed = await abandon(CORE, 12);
    expect(replayed).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
  });
});

describe('each card the closed pull request delivers is decided on its own set', () => {
  it('completes the card whose other pull request merged, and abandons the one with nothing merged', async () => {
    const s = await makeScenario('two-cards@example.com');
    const other = await workItemsService.createWorkItem(
      { projectId: s.project.id, kind: 'task', title: 'Delivered by the closed one alone' },
      s.ctx,
    );
    await workItemsService.updateStatus(other.id, 'in_progress', s.ctx);
    await twoPullRequests(s);
    await declare(s, CORE, 12, other.id);
    await merge(CORE, 11);

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'delivery_applied' });
    expect(closed).toHaveProperty(
      'deliveredItems',
      expect.arrayContaining([
        { workItemId: s.item.id, outcome: 'transitioned', toStatus: 'done' },
        { workItemId: other.id, outcome: 'transitioned', toStatus: 'in_progress' },
      ]),
    );
    expect(await statusOf(s.item.id)).toBe('done');
    expect(await statusOf(other.id)).toBe('in_progress');
  });
});

describe('a container reached only through its children’s pull requests', () => {
  async function storyWithTwoChildren(s: Scenario) {
    await adminDb.project.update({
      where: { id: s.project.id },
      data: { autoCompleteChildrenOnParentDone: true },
    });
    const parent = await workItemsService.createWorkItem(
      { projectId: s.project.id, kind: 'story', title: 'The story' },
      s.ctx,
    );
    await workItemsService.updateStatus(parent.id, 'in_progress', s.ctx);
    const kids = [];
    for (const title of ['Built by two pull requests', 'The sibling']) {
      const kid = await workItemsService.createWorkItem(
        { projectId: s.project.id, kind: 'subtask', title, parentId: parent.id },
        s.ctx,
      );
      await workItemsService.updateStatus(kid.id, 'in_progress', s.ctx);
      kids.push(kid);
    }
    // Both pull requests are the FIRST child's; the story inherits them.
    await open(CORE, 11);
    await open(CORE, 12);
    await declare(s, CORE, 11, kids[0]!.id);
    await declare(s, CORE, 12, kids[0]!.id);
    return { parent, built: kids[0]!, sibling: kids[1]! };
  }

  it('is NOT completed by the close while a sibling is unbuilt', async () => {
    const s = await makeScenario('container-held@example.com');
    const { parent, built, sibling } = await storyWithTwoChildren(s);
    const inherited = await adminDb.workItemDelivery.count({
      where: { workItemId: parent.id, inherited: true },
    });
    expect(inherited).toBe(2);
    const parentBefore = await statusOf(parent.id);
    await merge(CORE, 11);

    const closed = await abandon(CORE, 12);

    expect(closed).toHaveProperty(
      'deliveredItems',
      expect.arrayContaining([
        { workItemId: built.id, outcome: 'transitioned', toStatus: 'done' },
        expect.objectContaining({ workItemId: parent.id, outcome: 'open_children' }),
      ]),
    );
    expect(await statusOf(built.id)).toBe('done');
    expect(await statusOf(sibling.id)).toBe('in_progress');
    expect(await statusOf(parent.id)).toBe(parentBefore);
  });

  it('is completed by the close once every child is built', async () => {
    const s = await makeScenario('container-complete@example.com');
    const { parent, built, sibling } = await storyWithTwoChildren(s);
    await workItemsService.updateStatus(sibling.id, 'implemented', s.ctx);
    await merge(CORE, 11);

    await abandon(CORE, 12);

    expect(await statusOf(built.id)).toBe('done');
    expect(await statusOf(parent.id)).toBe('done');
  });

  it('holds nothing with the cascade switched off', async () => {
    const s = await makeScenario('container-no-cascade@example.com');
    const { parent, sibling } = await storyWithTwoChildren(s);
    await adminDb.project.update({
      where: { id: s.project.id },
      data: { autoCompleteChildrenOnParentDone: false },
    });
    await merge(CORE, 11);

    await abandon(CORE, 12);

    expect(await statusOf(parent.id)).toBe('done');
    expect(await statusOf(sibling.id)).toBe('in_progress');
  });
});
