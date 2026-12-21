import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { stackedTrunkRepairService } from '@/lib/services/stackedTrunkRepairService';
import { releaseProviderRepo } from '../helpers/releaseProviderRepo';
import { adminDb } from '../helpers/adminDb';
import { linkPrByIdentifier } from '../helpers/prLink';
import { truncateAuthTables } from '../helpers/db';

// MOTIR-13056 — a pull request merged into another pull request's head branch has reached the
// trunk once that pull request merges onto it. Real Postgres, the real webhook service, no mocks.
//
// The incident: codegraph #242 merged into #241's branch, #241 squash-merged into `main` two days
// later, and #242's card stayed Approved with "Not on trunk" on its row. The rule is stated on the
// merges, never on commit ancestry, which a squash merge erases — the first case varies the merge
// commit shape to say so.

const PASSWORD = 'hunter2hunter2';
const INSTALLATION_ID = 'inst-stacked';
const REPO_PROVIDER_ID = '9301';
const REPO = { owner: 'moooon', name: 'acme' };

interface Pr {
  number: number;
  headRef: string;
  baseRef: string;
  identifier: string;
}

async function makeScenario(email: string, cardCount: number) {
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
  const items = [];
  for (let i = 0; i < cardCount; i++) {
    const item = await workItemsService.createWorkItem(
      { projectId: project.id, kind: 'task', title: `Stacked change ${i + 1}` },
      ctx,
    );
    await workItemsService.updateStatus(item.id, 'in_progress', ctx);
    items.push(item);
  }
  await releaseProviderRepo(REPO_PROVIDER_ID);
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
        owner: REPO.owner,
        name: REPO.name,
        defaultBranch: 'main',
        archived: false,
      },
    ],
  });
  return { workspace, items };
}

function payload(
  pr: Pr,
  action: 'opened' | 'closed',
  opts: { merged?: boolean; mergedAt?: Date; mergeCommitSha?: string } = {},
) {
  const merged = opts.merged ?? false;
  return {
    action,
    installation: { id: INSTALLATION_ID, account: { login: 'moooon', type: 'Organization' } },
    repository: { id: Number(REPO_PROVIDER_ID) },
    pull_request: {
      number: pr.number,
      state: action === 'closed' ? 'closed' : 'open',
      merged,
      merged_at: merged ? (opts.mergedAt ?? new Date()).toISOString() : null,
      merge_commit_sha: opts.mergeCommitSha ?? null,
      title: `Change (${pr.identifier})`,
      head: { ref: pr.headRef },
      base: { ref: pr.baseRef },
      user: { id: 4242 },
    },
  };
}

async function open(pr: Pr) {
  await linkPrByIdentifier({
    identifier: pr.identifier,
    ...REPO,
    number: pr.number,
    headRef: pr.headRef,
    baseRef: pr.baseRef,
    title: `Change (${pr.identifier})`,
  });
  await githubWebhookService.handleEvent('pull_request', payload(pr, 'opened'));
}

function merge(pr: Pr, opts: { mergedAt?: Date; mergeCommitSha?: string } = {}) {
  return githubWebhookService.handleEvent(
    'pull_request',
    payload(pr, 'closed', { merged: true, ...opts }),
  );
}

async function statusOf(workItemId: string): Promise<string> {
  return (await adminDb.workItem.findUniqueOrThrow({ where: { id: workItemId } })).status;
}

async function prRow(number: number) {
  const repo = await adminDb.githubRepo.findFirstOrThrow({
    where: { repoId: REPO_PROVIDER_ID },
  });
  return adminDb.githubPullRequest.findUniqueOrThrow({
    where: { repoId_number: { repoId: repo.id, number } },
  });
}

const minutes = (n: number) => new Date(Date.UTC(2026, 11, 17, 12, n));

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a merge into another pull request’s branch, once that branch merges onto the trunk', () => {
  it.each([
    ['a squash merge', 'squash-sha'],
    ['a merge commit', 'merge-commit-sha'],
  ])('completes the inner card and clears its stranded base — %s', async (_label, sha) => {
    const s = await makeScenario(`stack-${sha}@example.com`, 2);
    const inner: Pr = {
      number: 242,
      headRef: 'inner-branch',
      baseRef: 'outer-branch',
      identifier: s.items[0]!.identifier,
    };
    const outer: Pr = {
      number: 241,
      headRef: 'outer-branch',
      baseRef: 'main',
      identifier: s.items[1]!.identifier,
    };
    await open(outer);
    await open(inner);

    // The inner merge lands on the side branch: held, not on the trunk.
    expect(await merge(inner, { mergedAt: minutes(1) })).toMatchObject({
      outcome: 'deferred_non_default_base',
    });
    expect(await statusOf(s.items[0]!.id)).toBe('implemented');
    expect((await prRow(242)).trunkViaPullRequest).toBeNull();

    // The outer merge onto `main` carries it.
    expect(await merge(outer, { mergedAt: minutes(5), mergeCommitSha: sha })).toMatchObject({
      outcome: 'transitioned',
      toStatus: 'done',
    });
    expect(await statusOf(s.items[1]!.id)).toBe('done');
    expect(await statusOf(s.items[0]!.id)).toBe('done');
    expect((await prRow(242)).trunkViaPullRequest).toBe(241);
    expect((await prRow(241)).trunkViaPullRequest).toBeNull();
  });

  it('carries a two-level stack: every card in it completes', async () => {
    const s = await makeScenario('stack-two-level@example.com', 3);
    const leaf: Pr = {
      number: 243,
      headRef: 'leaf-branch',
      baseRef: 'mid-branch',
      identifier: s.items[0]!.identifier,
    };
    const mid: Pr = {
      number: 242,
      headRef: 'mid-branch',
      baseRef: 'outer-branch',
      identifier: s.items[1]!.identifier,
    };
    const outer: Pr = {
      number: 241,
      headRef: 'outer-branch',
      baseRef: 'main',
      identifier: s.items[2]!.identifier,
    };
    for (const pr of [outer, mid, leaf]) await open(pr);
    await merge(leaf, { mergedAt: minutes(1) });
    await merge(mid, { mergedAt: minutes(2) });
    expect(await statusOf(s.items[0]!.id)).toBe('implemented');
    expect(await statusOf(s.items[1]!.id)).toBe('implemented');

    await merge(outer, { mergedAt: minutes(5) });

    for (const item of s.items) expect(await statusOf(item.id)).toBe('done');
    expect((await prRow(243)).trunkViaPullRequest).toBe(241);
    expect((await prRow(242)).trunkViaPullRequest).toBe(241);
  });

  it('keeps the hold on a pull request merged into the branch AFTER the branch had merged', async () => {
    const s = await makeScenario('stack-late@example.com', 2);
    const late: Pr = {
      number: 242,
      headRef: 'late-branch',
      baseRef: 'outer-branch',
      identifier: s.items[0]!.identifier,
    };
    const outer: Pr = {
      number: 241,
      headRef: 'outer-branch',
      baseRef: 'main',
      identifier: s.items[1]!.identifier,
    };
    await open(outer);
    await open(late);
    await merge(outer, { mergedAt: minutes(1) });

    // MOTIR-1873: the branch is dead; this merge reached nothing.
    expect(await merge(late, { mergedAt: minutes(5) })).toMatchObject({
      outcome: 'deferred_non_default_base',
    });
    expect(await statusOf(s.items[0]!.id)).toBe('implemented');
    expect((await prRow(242)).trunkViaPullRequest).toBeNull();

    // A redelivery of the outer merge, now that the late one is in the table, must not carry it.
    await merge(outer, { mergedAt: minutes(1) });
    expect((await prRow(242)).trunkViaPullRequest).toBeNull();
    expect(await statusOf(s.items[0]!.id)).toBe('implemented');
  });

  it('keeps the hold when the outer pull request closes without merging', async () => {
    const s = await makeScenario('stack-closed@example.com', 2);
    const inner: Pr = {
      number: 242,
      headRef: 'inner-branch',
      baseRef: 'outer-branch',
      identifier: s.items[0]!.identifier,
    };
    const outer: Pr = {
      number: 241,
      headRef: 'outer-branch',
      baseRef: 'main',
      identifier: s.items[1]!.identifier,
    };
    await open(outer);
    await open(inner);
    await merge(inner, { mergedAt: minutes(1) });

    await githubWebhookService.handleEvent('pull_request', payload(outer, 'closed'));

    expect(await statusOf(s.items[0]!.id)).toBe('implemented');
    expect((await prRow(242)).trunkViaPullRequest).toBeNull();
  });

  it('keeps the hold while the outer pull request is still open', async () => {
    const s = await makeScenario('stack-open@example.com', 2);
    const inner: Pr = {
      number: 242,
      headRef: 'inner-branch',
      baseRef: 'outer-branch',
      identifier: s.items[0]!.identifier,
    };
    const outer: Pr = {
      number: 241,
      headRef: 'outer-branch',
      baseRef: 'main',
      identifier: s.items[1]!.identifier,
    };
    await open(outer);
    await open(inner);
    await merge(inner, { mergedAt: minutes(1) });

    expect(await statusOf(s.items[0]!.id)).toBe('implemented');
    expect((await prRow(242)).trunkViaPullRequest).toBeNull();
  });

  it('holds the inner card on a sibling still open, and completes it when that sibling merges', async () => {
    const s = await makeScenario('stack-sibling@example.com', 2);
    const inner: Pr = {
      number: 242,
      headRef: 'inner-branch',
      baseRef: 'outer-branch',
      identifier: s.items[0]!.identifier,
    };
    const outer: Pr = {
      number: 241,
      headRef: 'outer-branch',
      baseRef: 'main',
      identifier: s.items[1]!.identifier,
    };
    // The inner card ALSO delivers a second, still-open pull request.
    const sibling: Pr = {
      number: 244,
      headRef: 'sibling-branch',
      baseRef: 'main',
      identifier: s.items[0]!.identifier,
    };
    await open(outer);
    await open(inner);
    await open(sibling);
    await merge(inner, { mergedAt: minutes(1) });

    await merge(outer, { mergedAt: minutes(5) });
    expect(await statusOf(s.items[0]!.id)).toBe('implemented');

    await merge(sibling, { mergedAt: minutes(8) });
    expect(await statusOf(s.items[0]!.id)).toBe('done');
  });
});

describe('the repair of cards already left behind', () => {
  async function leftBehind() {
    const s = await makeScenario('stack-repair@example.com', 3);
    const inner: Pr = {
      number: 242,
      headRef: 'inner-branch',
      baseRef: 'outer-branch',
      identifier: s.items[0]!.identifier,
    };
    const late: Pr = {
      number: 243,
      headRef: 'late-branch',
      baseRef: 'outer-branch',
      identifier: s.items[1]!.identifier,
    };
    const outer: Pr = {
      number: 241,
      headRef: 'outer-branch',
      baseRef: 'main',
      identifier: s.items[2]!.identifier,
    };
    for (const pr of [outer, inner, late]) await open(pr);
    await merge(inner, { mergedAt: minutes(1) });
    await merge(outer, { mergedAt: minutes(5) });
    await merge(late, { mergedAt: minutes(9) });
    // Rewind to what production holds today: nothing stamped, the carried card never moved.
    await adminDb.githubPullRequest.updateMany({ data: { trunkViaPullRequest: null } });
    await adminDb.workItem.update({
      where: { id: s.items[0]!.id },
      data: { status: 'implemented' },
    });
    return s;
  }

  it('a dry run decides and writes nothing', async () => {
    const s = await leftBehind();

    const report = await stackedTrunkRepairService.repair({ dryRun: true });

    expect(report.repos[0]).toMatchObject({ carried: [242], leftStranded: 1 });
    expect((await prRow(242)).trunkViaPullRequest).toBeNull();
    expect(await statusOf(s.items[0]!.id)).toBe('implemented');
  });

  it('stamps the carried merge, completes its card, and leaves the late merge stranded; a second run writes nothing', async () => {
    const s = await leftBehind();

    const report = await stackedTrunkRepairService.repair({ dryRun: false });

    expect(report.repos[0]).toMatchObject({ carried: [242] });
    expect(report.redecided).toEqual([
      { repoRef: 'moooon/acme', number: 242, outcome: 'transitioned' },
    ]);
    expect((await prRow(242)).trunkViaPullRequest).toBe(241);
    expect(await statusOf(s.items[0]!.id)).toBe('done');
    expect((await prRow(243)).trunkViaPullRequest).toBeNull();
    expect(await statusOf(s.items[1]!.id)).toBe('implemented');

    const again = await stackedTrunkRepairService.repair({ dryRun: false });
    expect(again.repos[0]!.carried).toEqual([]);
    expect(again.redecided).toEqual([]);
  });

  it('narrows to one repository and reports nothing for a repository with no side-branch merge', async () => {
    const s = await makeScenario('stack-repair-scope@example.com', 1);
    const plain: Pr = {
      number: 300,
      headRef: 'plain-branch',
      baseRef: 'main',
      identifier: s.items[0]!.identifier,
    };
    await open(plain);
    await merge(plain, { mergedAt: minutes(1) });

    const none = await stackedTrunkRepairService.repair({ dryRun: false, repoRef: 'other/repo' });
    expect(none.repos).toEqual([]);

    const scoped = await stackedTrunkRepairService.repair({
      dryRun: false,
      workspaceId: s.workspace.id,
      repoRef: 'Moooon/Acme',
    });
    expect(scoped.repos).toEqual([{ repoRef: 'moooon/acme', carried: [], leftStranded: 0 }]);
    expect(scoped.redecided).toEqual([]);
  });
});
