import { beforeEach, describe, expect, it } from 'vitest';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubPullRequestService } from '@/lib/services/githubPullRequestService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// MOTIR-13535 — THE LAST PULL REQUEST TO CLOSE WAS LINKED AFTER THE HELD MERGE.
//
// A card delivered by #11 and #13. #11 merges while #13 is open, so the card is
// held (MOTIR-3659). #12 is then linked. #13 is closed unmerged, and the card stays
// where it is because #12 is open (MOTIR-13527). #12 is closed unmerged: nothing is
// open, #11 is on the trunk, and no event is still to come.
//
// MOTIR-13530 completed a card on such a close only when a member merged while the
// CLOSING pull request was an open member. #11 merged before #12 was linked, so the
// last close sent the card back to In Progress, and closing #12 before #13 completed
// it instead. The hold is the card's: it is dated by when the card last left a done
// status, and the order of the two closes cannot matter.
//
// Real Postgres, the real webhook service, the real link path. No mocks. The
// fixtures are those of `changeRequestAbandonedLastMember.test.ts`, which pins the
// cases this rule must leave as they are.

const PASSWORD = 'hunter2hunter2';
const INSTALLATION_ID = 'inst-late-linked-last';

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

async function statusOf(workItemId: string): Promise<string> {
  const row = await adminDb.workItem.findUnique({ where: { id: workItemId } });
  return row!.status;
}

beforeEach(async () => {
  await truncateAuthTables();
});

/** #11 and #13 linked, #11 merged and held for #13, then #12 linked late. */
async function heldThenLateLink(s: Scenario) {
  await open(CORE, 11);
  await open(CORE, 13);
  await declare(s, CORE, 11);
  await declare(s, CORE, 13);
  expect(await merge(CORE, 11)).toMatchObject({ outcome: 'deferred_incomplete_delivery_set' });
  await open(CORE, 12);
  await declare(s, CORE, 12);
}

describe('a card held on a merge whose last open pull request was linked after it', () => {
  it('COMPLETES when the member the merge waited for closes first and the late one last', async () => {
    const s = await makeScenario('late-link-closes-last@example.com');
    await heldThenLateLink(s);

    const held = await statusOf(s.item.id);

    expect(await abandon(CORE, 13)).toMatchObject({ outcome: 'abandoned_member' });
    // The other one is still open, so the card stays where the hold left it.
    expect(await statusOf(s.item.id)).toBe(held);
    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
  });

  it('COMPLETES when the late one closes first and the member the merge waited for last', async () => {
    const s = await makeScenario('late-link-closes-first@example.com');
    await heldThenLateLink(s);

    const held = await statusOf(s.item.id);

    expect(await abandon(CORE, 12)).toMatchObject({ outcome: 'abandoned_member' });
    // The other one is still open, so the card stays where the hold left it.
    expect(await statusOf(s.item.id)).toBe(held);
    const closed = await abandon(CORE, 13);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
  });

  it('decides a reopened pull request as a merge when the merge that found it closed was held by a gate', async () => {
    const s = await makeScenario('closed-at-the-merge@example.com', { type: 'deploy' });
    await open(CORE, 11);
    await open(CORE, 12);
    await declare(s, CORE, 11);
    await declare(s, CORE, 12);
    expect(await abandon(CORE, 12)).toMatchObject({ outcome: 'abandoned_member' });
    // Nothing is open, so the merge decides the card, and the release gate holds it.
    expect(await merge(CORE, 11)).toMatchObject({ outcome: 'missing_artifact_evidence' });
    await reopen(CORE, 12);
    const held = await statusOf(s.item.id);

    const closed = await abandon(CORE, 12);

    // The card never completed, so #11 is still held: the close asks the gate again
    // instead of sending merged work back to In Progress.
    expect(closed).toMatchObject({ outcome: 'missing_artifact_evidence' });
    expect(await statusOf(s.item.id)).toBe(held);
  });

  it('passes the gates a merge passes: a deploy card with no artifact evidence is held', async () => {
    const s = await makeScenario('late-link-deploy@example.com', { type: 'deploy' });
    await heldThenLateLink(s);
    await abandon(CORE, 13);
    const held = await statusOf(s.item.id);

    const closed = await abandon(CORE, 12);

    expect(closed).toMatchObject({ outcome: 'missing_artifact_evidence' });
    expect(await statusOf(s.item.id)).toBe(held);
  });
});

describe('a merge the card already completed on is not held for a later pull request', () => {
  it('stays In Progress when the card was reopened by hand after the held merge completed it', async () => {
    const s = await makeScenario('late-link-reopened-card@example.com');
    await heldThenLateLink(s);
    await abandon(CORE, 13);
    expect(await abandon(CORE, 12)).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });

    // A person reopens the card, and a further attempt is linked and abandoned.
    await workItemsService.updateStatus(s.item.id, 'in_progress', s.ctx);
    await open(CORE, 14);
    await declare(s, CORE, 14);

    const closed = await abandon(CORE, 14);

    // #11 merged before the card left Done, and nothing has merged since.
    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'in_progress' });
    expect(await statusOf(s.item.id)).toBe('in_progress');
  });

  it('completes again on a merge that landed AFTER the card was reopened by hand', async () => {
    const s = await makeScenario('merged-after-reopen@example.com');
    await open(CORE, 11);
    await declare(s, CORE, 11);
    expect(await merge(CORE, 11)).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });

    await workItemsService.updateStatus(s.item.id, 'in_progress', s.ctx);
    // The merge time is the host's, to the second; keep it clear of the reopen.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await open(CORE, 12);
    await open(CORE, 13);
    await declare(s, CORE, 12);
    await declare(s, CORE, 13);
    expect(await merge(CORE, 12)).toMatchObject({ outcome: 'deferred_incomplete_delivery_set' });

    const closed = await abandon(CORE, 13);

    expect(closed).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
  });

  it('leaves a card that is still Done where it is when a follow-up is linked and closed', async () => {
    const s = await makeScenario('still-done@example.com');
    await open(CORE, 11);
    await declare(s, CORE, 11);
    expect(await merge(CORE, 11)).toMatchObject({ outcome: 'transitioned', toStatus: 'done' });
    await open(CORE, 12);
    await declare(s, CORE, 12);
    expect(await statusOf(s.item.id)).toBe('done');

    const closed = await abandon(CORE, 12);

    // Nobody reopened the card: #11 is on the trunk and nothing is open, which is
    // what Done says. The close has nothing to undo.
    expect(closed).toMatchObject({ outcome: 'noop', toStatus: 'done' });
    expect(await statusOf(s.item.id)).toBe('done');
  });
});
