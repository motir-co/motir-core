import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { liveCheckRows, type SuiteScopedCheckRow } from '@/lib/github/checkSuites';
import { derivePrCiState } from '@/lib/github/prCiState';
import type { ReportedCheckRun } from '@/lib/github/checkRuns';
import { reconcileRecordedCheckSet } from '@/lib/services/checkSetReconcile';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { linkPrByIdentifier } from '../helpers/prLink';

// MOTIR-13015 — A RE-RUN'S REPLACED ATTEMPT MUST NOT VOTE, ON EITHER PATH.
//
// Observed on motir-core#4557 @ `103979c9`, run 50390313129, suite 136181169692:
// "Re-run failed jobs" at 21:49. Attempt 1's `Vitest (2/20)` failed 21:46:03 and its
// `CI complete` (a `needs:` job, so attempt 2 has not created it yet) 21:48:48; the
// suite's red roll-up landed 21:48:49. Attempt 2's `Vitest (2/20)` pending from 21:49:38.
//   1. read side: the replaced attempt's `CI complete` failure kept voting;
//   2. reconcile side: after 10 stale-pending minutes the host's all-attempts read
//      returned attempt 2 (pending) AND attempt 1 (failure 21:46:03), and the failure
//      settled the running row.

const SUITE = '136181169692';
const CODEQL = '136181169999';
const SHA = '103979c9';

function at(hhmmss: string): Date {
  return new Date(`2026-12-18T${hhmmss}Z`);
}

type Row = SuiteScopedCheckRow & { commitSha: string; createdAt: Date };

function row(name: string, conclusion: string, when: Date | null, suite = SUITE): Row {
  return {
    checkName: name,
    conclusion,
    conclusionAt: when,
    checkSuiteId: suite,
    commitSha: SHA,
    createdAt: at('21:40:00'),
  };
}

function rollUp(conclusion: string, when: Date | null, suite = SUITE): Row {
  return { ...row('github-actions', conclusion, when, suite), suiteAggregate: true };
}

/** motir-core#4557's recorded rows at 22:00, before the reconcile wrote anything. */
function the4557Rows(): Row[] {
  return [
    row('Vitest (2/20)', 'pending', at('21:49:38')),
    row('CI complete', 'failure', at('21:48:48')),
    rollUp('failure', at('21:48:49')),
  ];
}

describe('liveCheckRows — failures of a replaced attempt (MOTIR-13015)', () => {
  it('AC 1 — the 4557 rows read RUNNING while the re-run runs', () => {
    const rows = the4557Rows();
    expect(liveCheckRows(rows).map((r) => r.checkName)).toEqual(['Vitest (2/20)']);
    expect(derivePrCiState(rows)).toBe('running');
  });

  it('AC 1 — the failing check of the replaced attempt is retired too, not only the not-yet-created job', () => {
    const rows = [...the4557Rows(), row('Vitest (1/20)', 'failure', at('21:46:03'))];
    expect(derivePrCiState(rows)).toBe('running');
  });

  it('AC 4 — a check that fails in the CURRENT attempt reads failing', () => {
    const rows = [...the4557Rows(), row('Vitest (3/20)', 'failure', at('21:58:00'))];
    expect(derivePrCiState(rows)).toBe('failing');
    expect(liveCheckRows(rows).map((r) => r.checkName)).toEqual(['Vitest (2/20)', 'Vitest (3/20)']);
  });

  it('AC 4 — a suite whose latest attempt finished red reads failing', () => {
    const rows = [
      row('Vitest (2/20)', 'failure', at('21:46:03')),
      row('CI complete', 'failure', at('21:48:48')),
      rollUp('failure', at('21:48:49')),
    ];
    expect(liveCheckRows(rows)).toEqual(rows);
    expect(derivePrCiState(rows)).toBe('failing');
  });

  it('a failure at the roll-up’s own instant is the replaced attempt’s; the next second is not', () => {
    const rows = [
      row('Vitest (2/20)', 'pending', at('21:49:38')),
      rollUp('failure', at('21:48:49')),
    ];
    expect(derivePrCiState([...rows, row('A', 'failure', at('21:48:49'))])).toBe('running');
    expect(derivePrCiState([...rows, row('B', 'failure', at('21:48:50'))])).toBe('failing');
  });

  it('a failure with no time cannot be ordered and keeps its vote', () => {
    expect(derivePrCiState([...the4557Rows(), row('Untimed', 'failure', null)])).toBe('failing');
  });

  it('AC 5 — another workflow’s failure at the same commit still votes independently', () => {
    const rows = [
      ...the4557Rows(),
      row('CodeQL analyze', 'failure', at('21:47:00'), CODEQL),
      rollUp('failure', at('21:47:01'), CODEQL),
    ];
    expect(derivePrCiState(rows)).toBe('failing');
    expect(liveCheckRows(rows).map((r) => r.checkName)).toEqual([
      'Vitest (2/20)',
      'CodeQL analyze',
      'github-actions',
    ]);
  });
});

// ── the reconcile half, through real Postgres ───────────────────────────────

const INSTALLATION_ID = 'inst-13015';
const REPO_PROVIDER_ID = '13015';
const FULL_SHA = '103979c9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

async function makePr(): Promise<string> {
  const user = await usersService.createUser({
    email: 'rerun13015@example.com',
    password: 'hunter2hunter2',
    name: 'Owner',
  });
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
  const item = await workItemsService.createWorkItem(
    { projectId: project.id, kind: 'task', title: 'A card' },
    ctx,
  );
  await workItemsService.updateStatus(item.id, 'in_progress', ctx);
  const headRef = `subtask/${item.identifier}-work`;
  await linkPrByIdentifier({
    identifier: item.identifier,
    owner: 'moooon',
    name: 'acme',
    number: 4557,
    headRef,
    title: `A change (${headRef})`,
  });
  await githubWebhookService.handleEvent('pull_request', {
    action: 'opened',
    installation: { id: INSTALLATION_ID, account: { login: 'moooon', type: 'Organization' } },
    repository: { id: Number(REPO_PROVIDER_ID) },
    pull_request: {
      number: 4557,
      state: 'open',
      merged: false,
      title: `A change (${headRef})`,
      head: { ref: headRef },
      base: { ref: 'main' },
      user: { id: 4242 },
    },
  });
  return (await adminDb.githubPullRequest.findFirst({ where: { number: 4557 } }))!.id;
}

function reported(
  name: string,
  conclusion: 'pending' | 'success' | 'failure',
  completedAt: Date | null,
): ReportedCheckRun {
  return {
    checkName: name,
    checkSuiteId: SUITE,
    conclusion,
    rawConclusion: conclusion === 'pending' ? null : conclusion,
    url: null,
    completedAt,
  };
}

async function reconcile(pullRequestId: string, host: ReportedCheckRun[]) {
  const recorded = await adminDb.githubCheckRun.findMany({ where: { pullRequestId } });
  return adminDb.$transaction((tx) =>
    reconcileRecordedCheckSet({ pullRequestId, commitSha: FULL_SHA, reported: host, recorded, tx }),
  );
}

async function conclusionOf(pullRequestId: string, name: string) {
  return (await adminDb.githubCheckRun.findFirst({ where: { pullRequestId, checkName: name } }))!;
}

beforeEach(async () => {
  await truncateAuthTables();
  _resetInstallationTokenCache();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function seedPending(pullRequestId: string, startedAt: Date) {
  await adminDb.githubCheckRun.create({
    data: {
      pullRequestId,
      commitSha: FULL_SHA,
      checkName: 'Vitest (2/20)',
      checkSuiteId: SUITE,
      conclusion: 'pending',
      conclusionAt: startedAt,
    },
  });
}

describe('reconcileRecordedCheckSet — a re-run’s pending row (MOTIR-13015)', () => {
  it('AC 2 — leaves the pending row alone when the host lists the running attempt AND the earlier failure', async () => {
    const pr = await makePr();
    await seedPending(pr, at('21:49:38'));
    const result = await reconcile(pr, [
      reported('Vitest (2/20)', 'pending', null),
      reported('Vitest (2/20)', 'failure', at('21:46:03')),
    ]);
    expect(result.settled).toBe(0);
    const stored = await conclusionOf(pr, 'Vitest (2/20)');
    expect(stored.conclusion).toBe('pending');
    expect(stored.conclusionAt).toEqual(at('21:49:38'));
  });

  it('AC 2 — refuses a verdict reached before the row started even when the host lists no running entry', async () => {
    const pr = await makePr();
    await seedPending(pr, at('21:49:38'));
    const result = await reconcile(pr, [reported('Vitest (2/20)', 'failure', at('21:46:03'))]);
    expect(result.settled).toBe(0);
    expect((await conclusionOf(pr, 'Vitest (2/20)')).conclusion).toBe('pending');
  });

  it('AC 3 — still settles a genuinely lost completion, reached after the row started', async () => {
    const pr = await makePr();
    await seedPending(pr, at('21:49:38'));
    const result = await reconcile(pr, [reported('Vitest (2/20)', 'success', at('22:16:37'))]);
    expect(result.settled).toBe(1);
    const stored = await conclusionOf(pr, 'Vitest (2/20)');
    expect(stored.conclusion).toBe('success');
    expect(stored.conclusionAt).toEqual(at('22:16:37'));
  });

  it('settles a row recorded with no time, as every row did before the column existed', async () => {
    const pr = await makePr();
    await adminDb.githubCheckRun.create({
      data: {
        pullRequestId: pr,
        commitSha: FULL_SHA,
        checkName: 'Vitest (2/20)',
        checkSuiteId: SUITE,
        conclusion: 'pending',
        conclusionAt: null,
      },
    });
    const result = await reconcile(pr, [reported('Vitest (2/20)', 'failure', at('21:46:03'))]);
    expect(result.settled).toBe(1);
  });
});
