import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { promoteIfCiAlreadyGreen } from '@/lib/services/ciPromotion';
import { settleLostCheckCompletions, shaToSettle } from '@/lib/services/lostCheckCompletionService';
import {
  deriveRecordedCiState,
  feedbackCommentBody,
  summarizeChecks,
} from '@/lib/services/ciFeedbackComments';
import { readReportedCheckSet } from '@/lib/services/checkSetReconcile';
import { readCommitWorkflowRuns } from '@/lib/github/checkRuns';
import {
  heldCancelledRuns,
  liveCheckRows,
  type SuiteScopedCheckRow,
} from '@/lib/github/checkSuites';
import { derivePrCiState, type PrCheckRunSlice } from '@/lib/github/prCiState';
import {
  failingCheckNames,
  isCiUndecidedAtHead,
  isLateCheckAtHead,
  isReRunAtHead,
} from '@/lib/github/pullRequestHead';
import { mintInstallationToken } from '@/lib/github/appAuth';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { linkPrByIdentifier } from '../helpers/prLink';

// Bug MOTIR-13770 — A WORKFLOW RUN CANCELLED BEFORE ITS FIRST CHECK KEPT A FULLY GREEN
// PULL REQUEST AT "Checks failing".
//
// Observed on motir-gateway#245 @ `f32221f0`, 2026-12-29: the "PR title" workflow ran
// twice at the head. GitHub cancelled the first run (suite 142307495230) before it had
// created a job, and the second (suite 142307500695) went green, as did CI and CodeQL.
// The cancelled run's only row is its roll-up. Its `cancelled` was recorded as `failure`,
// no rule could retire it, and the card never reached In Review.
//
// The ids, names and times below are that commit's. Real Postgres, the real webhook
// service, the real provider seam; `fetch` (the GitHub REST reads) and the token mint are
// what is stubbed.

vi.mock('@/lib/github/appAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/appAuth')>()),
  mintInstallationToken: vi.fn(async () => ({
    token: 'ghs_test',
    expiresAt: new Date(Date.now() + 3_600_000),
  })),
}));

const SHA = 'f32221f0ee6fd029231f170c7e3377f4e97bd7e9';
const CODEQL = '142307467700';
const CI = '142307495032';
const CANCELLED = '142307495230';
const REPLACEMENT = '142307500695';
const PR_TITLE_CHECK = 'Commit lint (PR title as the squash commit on main)';
const CANCELLED_RUN_URL = 'https://github.com/motir-co/motir-gateway/actions/runs/52620049352';

const WORKFLOW_OF: Record<string, { id: number; name: string; url: string }> = {
  [CODEQL]: { id: 363354314, name: 'PR #245', url: 'https://github.com/x/actions/runs/1' },
  [CI]: { id: 297650716, name: 'CI', url: 'https://github.com/x/actions/runs/2' },
  [CANCELLED]: { id: 429588217, name: 'PR title', url: CANCELLED_RUN_URL },
  [REPLACEMENT]: { id: 429588217, name: 'PR title', url: 'https://github.com/x/actions/runs/4' },
};

const at = (time: string) => new Date(`2026-12-29T${time}Z`);

/** One recorded row, as the folds read it. */
function row(
  checkSuiteId: string,
  checkName: string | null,
  conclusion: string,
  time: string,
  extra: Partial<PrCheckRunSlice> = {},
): PrCheckRunSlice {
  return {
    commitSha: SHA,
    checkSuiteId,
    checkName: checkName ?? 'github-actions',
    suiteAggregate: checkName === null,
    conclusion,
    conclusionAt: at(time),
    createdAt: at(time),
    ...extra,
  };
}

/** The recorded set at the head. `identified` = the host named the workflows. */
function rowsOf245(opts: { identified: boolean; replaced?: boolean }): PrCheckRunSlice[] {
  const rows = [
    row(CANCELLED, null, 'failure', '21:42:52', { suiteCancelled: true }),
    row(CODEQL, 'Analyze (go)', 'success', '21:45:48'),
    row(CODEQL, null, 'success', '21:45:49'),
    row(CI, 'Unit tests', 'success', '21:50:57'),
    row(CI, null, 'success', '22:03:40'),
    ...(opts.replaced === false
      ? []
      : [
          row(REPLACEMENT, PR_TITLE_CHECK, 'success', '21:43:24'),
          row(REPLACEMENT, null, 'success', '21:43:24'),
        ]),
  ];
  if (!opts.identified) return rows;
  return rows.map((r) => ({ ...r, workflowId: String(WORKFLOW_OF[r.checkSuiteId]!.id) }));
}

const headOf = (checkRuns: PrCheckRunSlice[]) => ({ headSha: SHA, checkRuns });

describe('the verdict over the rows of motir-gateway#245', () => {
  it('REPRODUCTION — reads passing once the later run of the same workflow is known', () => {
    const rows = rowsOf245({ identified: true });
    expect(derivePrCiState(rows)).toBe('passing');
    expect(liveCheckRows(rows).map((r) => r.checkSuiteId)).not.toContain(CANCELLED);
    expect(heldCancelledRuns(liveCheckRows(rows))).toEqual([]);
  });

  it('holds, neither failing nor passing, when no later run of that workflow exists', () => {
    const rows = rowsOf245({ identified: true, replaced: false });
    expect(derivePrCiState(rows)).toBe('running');
    expect(isCiUndecidedAtHead(headOf(rows))).toBe(true);
    expect(failingCheckNames(liveCheckRows(rows))).toEqual([]);
  });

  it('holds when the workflow is unknown — another suite is not evidence of a replacement', () => {
    expect(derivePrCiState(rowsOf245({ identified: false }))).toBe('running');
  });

  it('a later run retires it whatever that run says: its own rows decide', () => {
    const withReplacement = (conclusion: string) =>
      rowsOf245({ identified: true }).map((r) =>
        r.checkSuiteId === REPLACEMENT ? { ...r, conclusion } : r,
      );
    expect(derivePrCiState(withReplacement('failure'))).toBe('failing');
    expect(derivePrCiState(withReplacement('pending'))).toBe('running');
  });

  it('an EARLIER run of the workflow never replaces a later cancelled one', () => {
    const rows = [
      row('10', PR_TITLE_CHECK, 'success', '21:40:00', { workflowId: '1' }),
      row('11', null, 'failure', '21:41:00', { suiteCancelled: true, workflowId: '1' }),
    ];
    expect(derivePrCiState(rows)).toBe('running');
  });

  it('two cancelled runs in a row: the later one is the one that holds', () => {
    const rows = ['10', '11'].map((suite) =>
      row(suite, null, 'failure', '21:41:00', { suiteCancelled: true, workflowId: '1' }),
    );
    expect(heldCancelledRuns(liveCheckRows(rows)).map((r) => r.checkSuiteId)).toEqual(['11']);
  });

  it('a real failure beside a held run still reads failing, and names only the check', () => {
    const rows = [
      ...rowsOf245({ identified: false }),
      row(CI, 'Website (web/site)', 'failure', '22:04:00'),
    ];
    expect(derivePrCiState(rows)).toBe('failing');
    expect(failingCheckNames(liveCheckRows(rows))).toEqual(['Website (web/site)']);
  });

  it('a cancelled run that DID report a check keeps the failing verdict it always had', () => {
    const rows = [
      row(CANCELLED, PR_TITLE_CHECK, 'failure', '21:42:51'),
      row(CANCELLED, null, 'failure', '21:42:52', { suiteCancelled: true, workflowId: '1' }),
      row(CI, 'Unit tests', 'success', '21:50:57', { workflowId: '2' }),
    ];
    expect(derivePrCiState(rows)).toBe('failing');
  });

  it('a roll-up that FAILED with no check row (a startup failure) is still a failure', () => {
    const rows = [
      row('10', null, 'failure', '21:42:52', { workflowId: '1' }),
      row('11', PR_TITLE_CHECK, 'success', '21:43:24', { workflowId: '1' }),
    ];
    expect(derivePrCiState(rows)).toBe('failing');
  });

  it('replacing a run that reported nothing is not a re-run, and a held head has no late check', () => {
    expect(isReRunAtHead(headOf(rowsOf245({ identified: true })))).toBe(false);
    const late = row('142307600000', 'Late', 'pending', '22:30:00');
    expect(isLateCheckAtHead(headOf([...rowsOf245({ identified: true }), late]))).toBe(true);
    expect(isLateCheckAtHead(headOf([...rowsOf245({ identified: false }), late]))).toBe(false);
  });
});

describe('what the card says while a cancelled run holds it', () => {
  const body = (rows: (SuiteScopedCheckRow & { workflowName?: string })[]) =>
    feedbackCommentBody(summarizeChecks(rows), 'https://x/checks', 'pull request');
  const held = (extra: object) => ({
    ...row(CANCELLED, null, 'failure', '21:42:52', { suiteCancelled: true }),
    ...extra,
  });

  it('names a run whose workflow has no name or page by the workflow id', () => {
    const text = body([held({ workflowId: '77' })]);
    expect(text).toContain('A `workflow 77` run was cancelled');
    expect(text).not.toContain('succeeded');
  });

  it('names every held run, and counts the one other check', () => {
    const text = body([
      held({ workflowId: '77', workflowName: 'PR title' }),
      held({ checkSuiteId: '9' }),
      row(CI, 'Unit tests', 'success', '21:50:57'),
    ]);
    expect(text).toContain('`PR title` run was cancelled');
    expect(text).toContain('check suite 9');
    expect(text).toContain('The other check succeeded.');
    expect(text).toContain('re-run the cancelled runs');
  });

  it('a running check comes first, and the held run is in neither count', () => {
    const text = body([held({}), row(CI, 'Unit tests', 'pending', '21:50:57')]);
    expect(text).toContain('0 of 1 check complete');
    expect(text).not.toContain('failed');
  });
});

// ── The host, the webhooks and the card ─────────────────────────────────────

const INSTALLATION_ID = 'inst-13770';
const REPO_PROVIDER_ID = '13770';
const PR_NUMBER = 245;

/** The suites GitHub holds at the commit, and whether `/actions/runs` is answered. */
let suites: { id: string; conclusion: string | null; checks: string[] }[];
let actionsRuns: () => Response;
let fetchMock: ReturnType<typeof vi.fn>;
let clock: number;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const answerActionsRuns = () =>
  json({
    total_count: suites.length,
    workflow_runs: suites.map(({ id }) => ({
      check_suite_id: Number(id),
      workflow_id: WORKFLOW_OF[id]!.id,
      name: WORKFLOW_OF[id]!.name,
      html_url: WORKFLOW_OF[id]!.url,
    })),
  });

const GREEN_SUITES = () => [
  { id: CODEQL, conclusion: 'success', checks: ['Analyze (go)', 'Analyze (actions)'] },
  { id: CI, conclusion: 'success', checks: ['Unit tests', 'Website (web/site)'] },
];
const CANCELLED_SUITE = () => ({ id: CANCELLED, conclusion: 'cancelled', checks: [] as string[] });
const REPLACEMENT_SUITE = () => ({
  id: REPLACEMENT,
  conclusion: 'success',
  checks: [PR_TITLE_CHECK],
});

const state = (conclusion: string | null) => ({
  status: conclusion === null ? 'queued' : 'completed',
  conclusion,
});

function installFetch() {
  fetchMock = vi.fn(async (input: string) => {
    const url = String(input);
    if (url.includes('/actions/runs?')) return actionsRuns();
    if (url.includes('/check-suites?')) {
      return json({
        total_count: suites.length,
        check_suites: suites.map((s) => ({
          id: Number(s.id),
          app: { slug: 'github-actions' },
          ...state(s.conclusion),
          updated_at: at('22:05:00'),
        })),
      });
    }
    if (url.includes('/check-runs?')) {
      const runs = suites.flatMap((s) =>
        s.checks.map((name) => ({
          name,
          ...state(s.conclusion),
          completed_at: at('22:04:00'),
          check_suite: { id: Number(s.id) },
        })),
      );
      return json({ total_count: runs.length, check_runs: runs });
    }
    if (/\/pulls\/\d+\/files/.test(url)) return json([{ filename: 'main.go' }]);
    return json({}, 500);
  });
  vi.stubGlobal('fetch', fetchMock);
}

const actionsReads = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/actions/runs?')).length;

const envelope = {
  installation: { id: INSTALLATION_ID, account: { login: 'moooon', type: 'Organization' } },
  repository: { id: Number(REPO_PROVIDER_ID) },
};

/** The pull request as GitHub describes it, open and mergeable. */
const pullRequest = {
  number: PR_NUMBER,
  state: 'open',
  merged: false,
  title: 'A change',
  head: { ref: 'subtask/ACME-1-work', sha: SHA },
  base: { ref: 'main' },
  user: { id: 4242 },
};

async function makeCard() {
  const user = await usersService.createUser({
    email: 'cancelled-run@example.com',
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
    { projectId: project.id, kind: 'task', title: 'A change' },
    ctx,
  );
  await workItemsService.updateStatus(item.id, 'in_progress', ctx);
  await linkPrByIdentifier({
    identifier: item.identifier,
    owner: 'moooon',
    name: 'acme',
    number: PR_NUMBER,
    headRef: pullRequest.head.ref,
    title: 'A change',
  });
  await githubWebhookService.handleEvent('pull_request', {
    action: 'opened',
    ...envelope,
    pull_request: pullRequest,
  });
  // GitHub's mergeability answer, which a background job reads and this file is not about.
  await adminDb.githubPullRequest.updateMany({
    data: { mergeableState: 'clean', mergeableStateHeadSha: SHA },
  });
  expect((await cardRow(item.id)).status).toBe('implemented');
  return { id: item.id, ctx };
}

const cardRow = (id: string) => adminDb.workItem.findUniqueOrThrow({ where: { id } });
const prRow = () => adminDb.githubPullRequest.findFirstOrThrow({ where: { number: PR_NUMBER } });
const rollUpOf = (checkSuiteId: string) =>
  adminDb.githubCheckRun.findFirst({ where: { checkSuiteId, suiteAggregate: true } });

async function commentsOn(workItemId: string): Promise<string[]> {
  const rows = await adminDb.comment.findMany({ where: { workItemId } });
  return rows.map((r) => r.bodyMd);
}

const deliverSuite = (id: string, conclusion: string) =>
  githubWebhookService.handleEvent('check_suite', {
    action: 'completed',
    ...envelope,
    check_suite: {
      id: Number(id),
      head_sha: SHA,
      status: 'completed',
      conclusion,
      app: { slug: 'github-actions' },
      pull_requests: [{ number: PR_NUMBER }],
      updated_at: new Date((clock += 1000)).toISOString(),
    },
  });

const deliverCheck = (suite: string, name: string, conclusion: string) =>
  githubWebhookService.handleEvent('check_run', {
    action: 'completed',
    ...envelope,
    check_run: {
      name,
      head_sha: SHA,
      status: 'completed',
      conclusion,
      check_suite: { id: Number(suite) },
      pull_requests: [{ number: PR_NUMBER }],
      completed_at: new Date((clock += 1000)).toISOString(),
    },
  });

/** Every delivery GitHub sends for the suites it holds now, in suite order. */
async function deliverAll() {
  let last: unknown;
  for (const s of suites) {
    for (const name of s.checks) {
      last = await deliverCheck(s.id, name, s.conclusion!);
    }
    last = await deliverSuite(s.id, s.conclusion!);
  }
  return last;
}

beforeEach(async () => {
  await truncateAuthTables();
  clock = at('22:10:00').getTime(); // after every time the host read answers with
  suites = [];
  actionsRuns = answerActionsRuns;
  installFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(mintInstallationToken).mockClear();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a cancelled run with no check, delivered by GitHub', () => {
  it('REPRODUCTION — a later run of the same workflow replaced it: passing, and In Review', async () => {
    const card = await makeCard();
    suites = [...GREEN_SUITES(), CANCELLED_SUITE(), REPLACEMENT_SUITE()];

    const last = await deliverAll();

    expect(last).toMatchObject({ outcome: 'verified', ciState: 'passing' });
    expect(await cardRow(card.id)).toMatchObject({ status: 'in_review', ciState: 'passing' });
    const comments = await commentsOn(card.id);
    expect(comments.join('\n')).toContain('CI passing');
    expect(comments.join('\n')).not.toContain('CI failed');
    expect(await rollUpOf(CANCELLED)).toMatchObject({
      conclusion: 'failure',
      suiteCancelled: true,
      workflowId: '429588217',
      workflowName: 'PR title',
      workflowRunUrl: CANCELLED_RUN_URL,
    });
  });

  it('the cancelled run delivered LAST gives the same answer', async () => {
    const card = await makeCard();
    suites = [...GREEN_SUITES(), REPLACEMENT_SUITE(), CANCELLED_SUITE()];
    const last = await deliverAll();
    expect(last).toMatchObject({ ciState: 'passing' });
    expect((await cardRow(card.id)).status).toBe('in_review');
  });

  it('no later run of the workflow: held at Implemented, naming the run and no failure', async () => {
    const card = await makeCard();
    suites = [...GREEN_SUITES(), CANCELLED_SUITE()];

    const last = await deliverAll();

    // The host read a check delivery makes had already recorded the cancelled run, so the
    // card was never green in between; its own delivery has nothing to add.
    expect(last).toMatchObject({ outcome: 'noop', ciState: null });
    expect(last).not.toHaveProperty('promoted');
    expect((await cardRow(card.id)).status).toBe('implemented');
    expect((await cardRow(card.id)).ciState).toBe('running');
    const [comment] = await commentsOn(card.id);
    expect(comment).toContain(`[\`PR title\` run](${CANCELLED_RUN_URL}) was cancelled`);
    expect(comment).toContain('no later run of that workflow');
    expect(comment).toContain('No check failed');
    expect(comment).not.toContain('CI failed');
    expect(comment).not.toContain('did not pass');
    // The commit is not decided, so the sweep keeps asking.
    expect((await prRow()).ciDecidedSha).toBeNull();
  });

  it('the host refuses the workflow read: held, and the comment says why', async () => {
    const card = await makeCard();
    actionsRuns = () => json({ message: 'Resource not accessible by integration' }, 403);
    suites = [...GREEN_SUITES(), CANCELLED_SUITE(), REPLACEMENT_SUITE()];

    await deliverAll();

    expect((await cardRow(card.id)).status).toBe('implemented');
    const [comment] = await commentsOn(card.id);
    expect(comment).toContain(`check suite ${CANCELLED}`);
    expect(comment).toContain('could not read which workflow');
    expect(comment).not.toContain('CI failed');
  });

  it('re-running the cancelled run clears the hold, whatever the workflow read says', async () => {
    const card = await makeCard();
    actionsRuns = () => json({}, 403);
    suites = [...GREEN_SUITES(), CANCELLED_SUITE()];
    await deliverAll();
    expect((await cardRow(card.id)).status).toBe('implemented');

    suites = [
      ...GREEN_SUITES(),
      { id: CANCELLED, conclusion: 'success', checks: [PR_TITLE_CHECK] },
    ];
    await deliverCheck(CANCELLED, PR_TITLE_CHECK, 'success');
    await deliverSuite(CANCELLED, 'success');

    expect((await cardRow(card.id)).status).toBe('in_review');
    expect(await rollUpOf(CANCELLED)).toMatchObject({
      conclusion: 'success',
      suiteCancelled: false,
    });
  });

  it('a run cancelled at a head already In Review takes the merge question back', async () => {
    const card = await makeCard();
    suites = GREEN_SUITES();
    await deliverAll();
    expect((await cardRow(card.id)).status).toBe('in_review');
    const awaiting = () =>
      adminDb.approvalGate.count({ where: { workItemId: card.id, state: 'awaiting' } });
    const before = await awaiting();

    suites = [...GREEN_SUITES(), CANCELLED_SUITE()];
    expect(await deliverSuite(CANCELLED, 'cancelled')).toMatchObject({
      outcome: 'cancelled_recorded',
      ciState: null,
    });

    expect(before).toBeGreaterThan(0);
    expect(await awaiting()).toBe(0);
    expect((await cardRow(card.id)).ciState).toBe('running');
  });

  it('a redelivery of the cancelled run says nothing twice and reports the set’s verdict', async () => {
    const card = await makeCard();
    suites = [CANCELLED_SUITE()];
    await deliverSuite(CANCELLED, 'cancelled');
    const again = await deliverSuite(CANCELLED, 'cancelled');
    expect(again).toMatchObject({ outcome: 'noop', ciState: null });
    expect(await commentsOn(card.id)).toHaveLength(1);
  });

  it('asks the host for workflows only at a commit that holds such a run', async () => {
    await makeCard();
    suites = GREEN_SUITES();
    await deliverAll();
    expect(actionsReads()).toBe(0);
  });
});

describe('a cancelled run whose workflow is learned later', () => {
  /** Held because the first read was refused; the host answers from here on. */
  async function heldCard() {
    const card = await makeCard();
    actionsRuns = () => json({}, 403);
    suites = [...GREEN_SUITES(), CANCELLED_SUITE(), REPLACEMENT_SUITE()];
    await deliverAll();
    expect((await cardRow(card.id)).status).toBe('implemented');
    actionsRuns = answerActionsRuns;
    return card;
  }

  it('the sweep identifies it, corrects the comment and promotes the card', async () => {
    const card = await heldCard();
    const pr = await prRow();
    const settled = await settleLostCheckCompletions({
      pullRequestId: pr.id,
      workspaceId: card.ctx.workspaceId,
      now: new Date(),
    });
    expect(settled).toEqual({ settled: true, promoted: [card.id] });
    expect((await cardRow(card.id)).status).toBe('in_review');
    expect((await commentsOn(card.id)).join('\n')).toContain('CI passing');
    expect((await prRow()).ciDecidedSha).toBe(SHA);
  });

  it('a row recorded as a plain failure, before the cancellation was kept, is healed too', async () => {
    const card = await heldCard();
    await adminDb.githubCheckRun.updateMany({ data: { suiteCancelled: false } });
    await promoteIfCiAlreadyGreen(card.id, card.ctx);
    expect((await cardRow(card.id)).status).toBe('in_review');
  });

  it('a commit marked decided is asked about again when a cancelled run holds it', () => {
    const held = rowsOf245({ identified: false }).map((r) => ({ ...r, updatedAt: r.createdAt }));
    const known = rowsOf245({ identified: true }).map((r) => ({ ...r, updatedAt: r.createdAt }));
    const now = at('23:00:00');
    expect(shaToSettle({ checkRuns: held, ciDecidedSha: SHA }, now)).toBe(SHA);
    expect(shaToSettle({ checkRuns: known, ciDecidedSha: SHA }, now)).toBeNull();
  });

  it('the recorded verdict a failed render falls back to is not a pass', async () => {
    const card = await heldCard();
    expect(await deriveRecordedCiState((await prRow()).id, card.ctx.workspaceId, SHA)).toBeNull();
  });
});

describe('readCommitWorkflowRuns', () => {
  const read = (sha = SHA) => readCommitWorkflowRuns('1', 'moooon', 'acme', sha);

  it('answers each run’s suite and workflow, and skips one that names neither', async () => {
    actionsRuns = () =>
      json({
        total_count: 3,
        workflow_runs: [null, { check_suite_id: 1 }, { check_suite_id: 2, workflow_id: 7 }],
      });
    expect(await read()).toEqual([
      { checkSuiteId: '2', workflowId: '7', workflowName: null, workflowRunUrl: null },
    ]);
  });

  it('is no answer when the host refuses, is unreachable, or holds more than one page', async () => {
    expect(await read('not-a-sha')).toBeNull();
    actionsRuns = () => json({}, 403);
    expect(await read()).toBeNull();
    actionsRuns = () => {
      throw new Error('unreachable');
    };
    expect(await read()).toBeNull();
    actionsRuns = () => json({ total_count: 101, workflow_runs: [] });
    expect(await read()).toBeNull();
    actionsRuns = () => json({ total_count: 0 });
    expect(await read()).toEqual([]);
  });

  it('leaves a suite the runs answer does not mention unidentified', async () => {
    suites = [CANCELLED_SUITE()];
    actionsRuns = () => json({ total_count: 0, workflow_runs: [] });
    const set = await readReportedCheckSet({
      installationId: '1',
      owner: 'moooon',
      name: 'acme',
      commitSha: SHA,
    });
    expect(set).toHaveLength(1);
    expect(set![0]).toMatchObject({ suiteCancelled: true, conclusion: 'failure' });
    expect(set![0]).not.toHaveProperty('workflow');
  });
});
