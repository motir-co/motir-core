import type { GithubInstallation, GithubRepo } from '@/generated/prisma/client';
import {
  MotirAiBadRequestError,
  MotirAiCodeGraphRefusedError,
  MotirAiUnavailableError,
} from '@/lib/ai/errors';
import { listCodeGraphUnreportedBranches } from '@/lib/ai/motirAiClient';
import { getGitProvider } from '@/lib/git';
import {
  BranchPullRequestReadError,
  listBranchPullRequests,
  readBranchExists,
  type BranchPullRequest,
} from '@/lib/github/branchPullRequests';
import { repoRefOf } from '@/lib/github/indexEnqueue';
import {
  OPEN_PULL_REQUESTS_PER_PAGE,
  OpenPullRequestReadError,
  listOpenPullRequests,
  type OpenPullRequest,
} from '@/lib/github/openPullRequests';
import type { GithubCallerContext } from '@/lib/github/restRetry';
import { enqueueCodeGraphForward } from '@/lib/jobs/codeGraphForward';
import type { CodeGraphForwardData } from '@/lib/jobs/types';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { withSystemContext } from '@/lib/workspaces/context';

// THE CODE-GRAPH BRANCH RECONCILE (MOTIR-13543 · bug MOTIR-13537) — the service
// behind `system.code-graph-branch-reconcile`.
//
// motir-codegraph keeps a branch's code until a pull-request report or a retire
// lets it go. The webhook forward (`githubCodeGraphForwardService`) sends each one
// once, and one that is lost (the delivery never came, or the code graph could not
// apply it) is never sent again: the branch then stays live for its whole 30-day
// window, costing derive turns, search and disk. This pass sends it again. For each
// connected GitHub repository it asks motir-ai which branches the code graph holds
// with no pull-request report, asks GitHub what is true of each one NOW, and
// enqueues the existing forward:
//
//   - same-repository pull requests on the head → one `pull_request_state` forward
//     per pull request, with its own state, its draft flag and the host's times;
//   - none, and the branch is gone (404)        → one `retire`;
//   - none, and the branch is live              → nothing (the 30-day window is its);
//   - a pull request headed in a fork           → never forwarded.
//
// ⚠️ A REPORTED BRANCH CAN STILL BE STORED WRONG (MOTIR-13832). The list names only
// branches with NO report, so a draft the code graph stored as ready is not on it:
// one reported before the code graph knew the draft flag (MOTIR-13718), or one whose
// `converted_to_draft` was lost. GitHub sends nothing more for it, and its branch
// keeps being indexed. So the pass then lists each registered repository's OPEN pull
// requests and reports every draft again, with its flag and the host's `updated_at`.
// The code graph records one it had as ready and lets the branch go; one it had right,
// or whose branch it does not hold, is a settled no-op. Only drafts are sent: a ready
// pull request's report WAITS up to a day for a branch the code graph does not hold
// (`codeGraphForward.ts`), and its own events already report it.
//
// It is built on the one-time open report's reads (`openPullRequestReportService`):
// one cross-tenant read under `withSystemContext` (`github_repo`'s RLS answers a
// silent subset under any narrower context), and the token minted through the seam
// with the repository's owner. The token is minted before a repository's first
// GitHub read, so one motir-ai answers not-registered costs none; it is never
// logged, returned or put in an error.
//
// ⚠️ IT KEEPS NO STATE AND WRITES NO ROW OF ITS OWN. Each forward is a `job_queue`
// row; nothing else is written and no cursor is kept. A second pass enqueues the
// same forwards, which the code graph's newest-wins rule answers `stale`, and a
// pass that is missed or fails costs only the delay until the next tick.
//
// ⚠️ A RETIRE CANNOT BE UNDONE, SO NOTHING IS FORWARDED ON A PARTIAL READ. A
// repository's forwards are enqueued only after every page it was given resolved;
// an outage of motir-ai or GitHub part-way through forwards nothing for it. And
// "the list cannot be asked for" (`not_available`) is its own outcome, never an
// empty list.

/** Pages of one repository's list read in one pass; hitting it is reported, not hidden. */
export const MAX_UNREPORTED_BRANCH_PAGES_PER_REPO = 10;

/**
 * GitHub reads (a head's pull requests, a branch's existence, a page of a repository's
 * open pull requests) one pass may spend.
 */
export const MAX_GITHUB_READS_PER_PASS = 2000;

/** How one repository's part of the pass ended. */
export type CodeGraphBranchReconcileOutcome =
  /** The list was read and every decided forward enqueued. */
  | 'reconciled'
  /** motir-ai has no code graph registered for it: settled, nothing to do. */
  | 'not_registered'
  /** motir-ai or the code graph does not serve the list yet. Never an empty list. */
  | 'not_available'
  /** motir-ai (or the code graph behind it) could not answer; nothing forwarded. */
  | 'unavailable'
  /** The token could not be minted or GitHub could not answer; nothing forwarded. */
  | 'github_unavailable'
  /** motir-ai refused the request (an erased organisation, a refused cursor). */
  | 'refused';

/** One repository's part of the pass. */
export interface CodeGraphBranchReconcileRepoReport {
  repoRef: string;
  organizationId: string;
  outcome: CodeGraphBranchReconcileOutcome;
  /** Pages of the list read. */
  pages: number;
  /** Branches the list named. */
  listed: number;
  /** Whether a bound stopped this repository before its list was fully resolved. */
  truncated: boolean;
  /** Forwards enqueued, by what they report. */
  forwarded: { open: number; closed: number; merged: number; retire: number };
  /** Branches with no pull request to report that are left to the 30-day window. */
  leftAlone: number;
  /** Pull requests headed in another repository, or in a deleted fork. */
  skippedForks: number;
  /** Same-repository rows that could not be read as a pull request of the branch. */
  skippedMalformed: number;
  /** Listed refs equal to the repository's default branch. */
  skippedDefaultBranch: number;
  /** Open drafts reported again, whatever the list named; counted in `forwarded.open` too. */
  draftsReported: number;
  /** Open drafts not reported: their head has a ready pull request, or the open ones were not all read. */
  draftsSkipped: number;
  /** Set when `outcome` is not `reconciled` and an error said why. */
  error?: string;
}

/** What one pass decided and enqueued. Kept as the job's step result. */
export interface CodeGraphBranchReconcileReport {
  repos: CodeGraphBranchReconcileRepoReport[];
  /** `owner/name` of every archived row skipped. */
  skippedArchived: string[];
  /** `owner/name` of every non-GitHub row skipped: these reads are GitHub's only. */
  skippedNonGithub: string[];
  totals: {
    repos: number;
    reconciled: number;
    notRegistered: number;
    notAvailable: number;
    unavailable: number;
    githubUnavailable: number;
    refused: number;
    truncated: number;
    listed: number;
    forwarded: number;
    leftAlone: number;
    draftsReported: number;
    draftsSkipped: number;
  };
}

type RepoWithInstallation = GithubRepo & { installation: GithubInstallation };

/** The installation token could not be minted. Carries the cause's message only. */
class InstallationTokenError extends Error {
  constructor(cause: unknown) {
    super(`could not mint an installation token: ${errorDetail(cause)}`);
    this.name = 'InstallationTokenError';
  }
}

/** The GitHub reads left in this pass, shared by every repository in it. */
interface ReadBudget {
  left: number;
}

/** One repository being reconciled: its row, its report and what it decided so far. */
interface RepoPass {
  repo: RepoWithInstallation;
  repoRef: string;
  report: CodeGraphBranchReconcileRepoReport;
  decided: CodeGraphForwardData[];
  budget: ReadBudget;
  site: GithubCallerContext;
  /** The installation token once minted; minted before the first GitHub read. */
  token: string | null;
}

export const codeGraphBranchReconcileService = {
  /** Reconcile every in-scope repository's unreported branches and open drafts against GitHub. */
  async reconcile(
    opts: { workspaceId?: string; repoRef?: string } = {},
  ): Promise<CodeGraphBranchReconcileReport> {
    // A deployment that never wanted Motir AI holds no code graph to reconcile:
    // that is a configuration, not a fault. A partly configured one still throws
    // from the client, below.
    if (!process.env['MOTIR_AI_URL'] && !process.env['MOTIR_AI_SERVICE_TOKEN']) {
      return { repos: [], skippedArchived: [], skippedNonGithub: [], totals: totalsOf([]) };
    }
    const all = await withSystemContext((tx) =>
      githubRepoRepository.listWithInstallation(
        tx,
        opts.workspaceId ? { workspaceId: opts.workspaceId } : {},
      ),
    );
    const wanted = opts.repoRef?.toLowerCase();
    const inScope = wanted ? all.filter((r) => repoRefOf(r).toLowerCase() === wanted) : all;

    const skippedNonGithub: string[] = [];
    const skippedArchived: string[] = [];
    const repos = new Map<string, RepoWithInstallation>();
    for (const row of inScope) {
      // One organisation holds one code graph per repository, however many of its
      // workspaces connected it.
      const key = `${row.organizationId}:${repoRefOf(row).toLowerCase()}`;
      if (row.provider !== 'github') skippedNonGithub.push(repoRefOf(row));
      else if (row.archived) skippedArchived.push(repoRefOf(row));
      else if (!repos.has(key)) repos.set(key, row);
    }

    const budget: ReadBudget = { left: MAX_GITHUB_READS_PER_PASS };
    const reports: CodeGraphBranchReconcileRepoReport[] = [];
    for (const repo of repos.values()) reports.push(await reconcileRepo(repo, budget));
    return { repos: reports, skippedArchived, skippedNonGithub, totals: totalsOf(reports) };
  },
};

function totalsOf(
  reports: CodeGraphBranchReconcileRepoReport[],
): CodeGraphBranchReconcileReport['totals'] {
  const count = (outcome: CodeGraphBranchReconcileOutcome) =>
    reports.filter((r) => r.outcome === outcome).length;
  const sum = (pick: (r: CodeGraphBranchReconcileRepoReport) => number) =>
    reports.reduce((total, r) => total + pick(r), 0);
  return {
    repos: reports.length,
    reconciled: count('reconciled'),
    notRegistered: count('not_registered'),
    notAvailable: count('not_available'),
    unavailable: count('unavailable'),
    githubUnavailable: count('github_unavailable'),
    refused: count('refused'),
    truncated: reports.filter((r) => r.truncated).length,
    listed: sum((r) => r.listed),
    forwarded: sum(
      (r) => r.forwarded.open + r.forwarded.closed + r.forwarded.merged + r.forwarded.retire,
    ),
    leftAlone: sum((r) => r.leftAlone),
    draftsReported: sum((r) => r.draftsReported),
    draftsSkipped: sum((r) => r.draftsSkipped),
  };
}

function newPass(repo: RepoWithInstallation, budget: ReadBudget): RepoPass {
  const repoRef = repoRefOf(repo);
  return {
    repo,
    repoRef,
    report: {
      repoRef,
      organizationId: repo.organizationId,
      outcome: 'reconciled',
      pages: 0,
      listed: 0,
      truncated: false,
      forwarded: { open: 0, closed: 0, merged: 0, retire: 0 },
      leftAlone: 0,
      skippedForks: 0,
      skippedMalformed: 0,
      skippedDefaultBranch: 0,
      draftsReported: 0,
      draftsSkipped: 0,
    },
    decided: [],
    budget,
    site: { caller: 'codeGraphBranchReconcile', installationId: repo.installation.installationId },
    token: null,
  };
}

/** One repository: read, decide, and only then enqueue. Never throws for one repository's own failure. */
async function reconcileRepo(
  repo: RepoWithInstallation,
  budget: ReadBudget,
): Promise<CodeGraphBranchReconcileRepoReport> {
  const pass = newPass(repo, budget);
  const { report } = pass;
  // The pass's GitHub reads are spent: nothing is read for this repository at all,
  // and the next pass starts again from its first page.
  if (budget.left <= 0) {
    report.truncated = true;
    return report;
  }

  try {
    report.outcome = await resolveRepo(pass);
    if (report.outcome === 'reconciled') await resolveOpenDrafts(pass);
  } catch (err) {
    const outcome = outcomeOfError(err);
    // An unauthorised or misconfigured motir-ai client is wrong for every
    // repository at once: it fails the run instead of being recorded on each.
    if (outcome === null) throw err;
    report.outcome = outcome;
    report.error = errorDetail(err);
  }

  if (report.outcome !== 'reconciled') {
    console.warn('[code-graph-branch-reconcile] repository not reconciled', {
      repoRef: pass.repoRef,
      outcome: report.outcome,
      error: report.error ?? null,
    });
    return report;
  }
  for (const forward of pass.decided) {
    // Never throws into this loop: the door logs and swallows its own failures.
    await enqueueCodeGraphForward(forward);
    report.forwarded[forward.kind === 'retire' ? 'retire' : forward.state] += 1;
  }
  return report;
}

/** Which outcome an error is, by its type; null for one that must fail the run. */
function outcomeOfError(err: unknown): CodeGraphBranchReconcileOutcome | null {
  if (
    err instanceof MotirAiCodeGraphRefusedError &&
    err.problemCode === 'codegraph_repository_not_registered'
  ) {
    return 'not_registered';
  }
  if (err instanceof MotirAiUnavailableError) return 'unavailable';
  if (
    err instanceof BranchPullRequestReadError ||
    err instanceof OpenPullRequestReadError ||
    err instanceof InstallationTokenError
  ) {
    return 'github_unavailable';
  }
  if (err instanceof MotirAiBadRequestError) return 'refused';
  return null;
}

/** Page the repository's list and resolve every branch on it. */
async function resolveRepo(pass: RepoPass): Promise<'reconciled' | 'not_available'> {
  const { repo, repoRef, report } = pass;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_UNREPORTED_BRANCH_PAGES_PER_REPO; page += 1) {
    const answer = await listCodeGraphUnreportedBranches({
      coreOrganizationId: repo.organizationId,
      repoRef,
      ...(cursor === null ? {} : { cursor }),
    });
    if (answer.kind === 'not_available') return 'not_available';
    report.pages += 1;
    report.listed += answer.branches.length;
    for (const branch of answer.branches) {
      if (!(await resolveBranch(pass, branch.ref))) {
        report.truncated = true;
        return 'reconciled';
      }
    }
    cursor = answer.nextCursor;
    if (cursor === null) return 'reconciled';
  }
  report.truncated = true;
  return 'reconciled';
}

/** Spend one GitHub read of the pass's budget; false when none is left. */
function spendRead(budget: ReadBudget): boolean {
  if (budget.left <= 0) return false;
  budget.left -= 1;
  return true;
}

async function tokenOf(pass: RepoPass): Promise<string> {
  if (pass.token !== null) return pass.token;
  try {
    // `owner` picks the App by the repository's provenance (MOTIR-5843). A revoked
    // or uninstalled installation fails here and is reported on this repository.
    const { token } = await getGitProvider('github').mintInstallationToken(
      pass.repo.installation.installationId,
      { owner: pass.repo.owner },
    );
    pass.token = token;
    return token;
  } catch (err) {
    throw new InstallationTokenError(err);
  }
}

/**
 * Decide one listed branch. Answers false when the pass's GitHub reads ran out
 * before the branch could be decided; nothing is decided for it then.
 */
async function resolveBranch(pass: RepoPass, ref: string): Promise<boolean> {
  const { repo, report, budget, site } = pass;
  // Defensive: the code graph never lists a default branch.
  if (ref === repo.defaultBranch) {
    report.skippedDefaultBranch += 1;
    return true;
  }
  if (!spendRead(budget)) return false;
  const token = await tokenOf(pass);
  const list = await listBranchPullRequests(token, repo.owner, repo.name, repo.repoId, ref, site);
  report.skippedForks += list.forks;
  report.skippedMalformed += list.malformed;
  // The code graph retires a branch the moment an ended report is recorded while
  // no open one is, and forwards are delivered in no fixed order. So a head with
  // an open pull request sends its open reports ONLY: an ended report beside one
  // could land first and retire a branch whose pull request is open. A draft counts
  // with the ended ones (MOTIR-13718), as the code graph counts it.
  const open = list.pullRequests.filter((pr) => pr.state === 'open' && pr.draft !== true);
  if (open.length > 0) {
    for (const pr of open) pass.decided.push(stateForward(pass, ref, pr));
    return true;
  }
  // A row of this repository that could not be read, or a page that was full, means
  // the head may hold a pull request this pass did not see, and it may be open:
  // nothing is retired on that, by an ended or a draft's report or by a retire.
  const complete = list.malformed === 0 && !list.truncated;
  if (complete && list.pullRequests.length > 0) {
    for (const pr of list.pullRequests) pass.decided.push(stateForward(pass, ref, pr));
    return true;
  }
  if (!complete) {
    report.leftAlone += 1;
    return true;
  }
  if (!spendRead(budget)) return false;
  if (await readBranchExists(token, repo.owner, repo.name, ref, site)) {
    report.leftAlone += 1;
  } else {
    pass.decided.push({
      kind: 'retire',
      coreOrganizationId: repo.organizationId,
      repoRef: pass.repoRef,
      ref,
    });
  }
  return true;
}

/**
 * The repository's open pull requests, by whether they are drafts. `complete` is false
 * when a bound stopped the walk or a row could not be read: a head may then have a
 * ready pull request that is not in `readyHeads`.
 */
async function readOpenPullRequests(
  pass: RepoPass,
): Promise<{ drafts: OpenPullRequest[]; readyHeads: Set<string>; complete: boolean }> {
  const { repo, report, budget, site } = pass;
  const drafts: OpenPullRequest[] = [];
  const readyHeads = new Set<string>();
  let complete = true;
  // One read of the budget is spent before each page is asked for.
  if (!spendRead(budget)) {
    report.truncated = true;
    return { drafts, readyHeads, complete: false };
  }
  const token = await tokenOf(pass);
  for await (const page of listOpenPullRequests(token, repo.owner, repo.name, repo.repoId, site)) {
    if (page.malformed > 0) complete = false;
    for (const pr of page.reports) {
      if (pr.draft) drafts.push(pr);
      else readyHeads.add(pr.headRef);
    }
    const more = page.scanned === OPEN_PULL_REQUESTS_PER_PAGE;
    if (page.truncated || (more && !spendRead(budget))) {
      report.truncated = true;
      complete = false;
      break;
    }
  }
  return { drafts, readyHeads, complete };
}

/**
 * Decide the repository's open drafts (MOTIR-13832). The code graph lets a branch go at
 * a draft's report while it knows of no ready pull request on it, so a draft is
 * reported only when every open pull request was read and none on its head is ready.
 */
async function resolveOpenDrafts(pass: RepoPass): Promise<void> {
  const { repo, report } = pass;
  const { drafts, readyHeads, complete } = await readOpenPullRequests(pass);
  // A branch the list named is already decided, from a read of its own.
  const decided = new Set(pass.decided.map((forward) => forward.ref));
  for (const pr of drafts) {
    if (pr.headRef === repo.defaultBranch || decided.has(pr.headRef)) continue;
    if (!complete || readyHeads.has(pr.headRef)) {
      report.draftsSkipped += 1;
      continue;
    }
    pass.decided.push(
      stateForward(pass, pr.headRef, {
        number: pr.number,
        state: 'open',
        draft: true,
        updatedAt: pr.updatedAt,
      }),
    );
    report.draftsReported += 1;
  }
}

/** A pull request's state as the forward carries it: the host's own times, unchanged. */
function stateForward(pass: RepoPass, ref: string, pr: BranchPullRequest): CodeGraphForwardData {
  return {
    kind: 'pull_request_state',
    coreOrganizationId: pass.repo.organizationId,
    repoRef: pass.repoRef,
    ref,
    pullRequestNumber: pr.number,
    state: pr.state,
    ...(pr.draft === true ? { draft: true as const } : {}),
    ...(pr.mergedAt === undefined ? {} : { mergedAt: pr.mergedAt }),
    reportedAt: pr.updatedAt,
  };
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}
