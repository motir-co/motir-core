import { getGitProvider } from '@/lib/git';
import { MergeChangeRequestError } from '@/lib/git/errors';
import type { GithubBranchApprovalRule, Prisma } from '@/generated/prisma/client';
import type { RequiredApprovalsDto } from '@/lib/dto/github';
import { sendEvent } from '@/lib/jobs/sendEvent';
import { githubBranchApprovalRuleRepository } from '@/lib/repositories/githubBranchApprovalRuleRepository';
import { githubPullRequestRepository } from '@/lib/repositories/githubPullRequestRepository';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';

// HOW MANY APPROVALS GITHUB REQUIRES INTO A BRANCH (MOTIR-13012) — read from the host,
// cached per `(repository, branch)`, and kept current.
//
// ── Why a cache, and why the page never fills it ────────────────────────────────
// A board, a list and a work item all draw pull requests, and a card that waited on
// GitHub for this number would be as slow as GitHub is. So a page read only READS the
// stored rows (`readForRows`) and hands back the branches that are missing or stale
// (`due`); the caller asks for those AFTER its own transaction, as a job event
// (`requestRefreshes`), which never throws. The READ itself happens in a job
// (`refreshBranch`), once per branch however many pull requests target it.
//
// ── How it stays current — a bound the code states and a test pins ──────────────
//   1. WEBHOOKS are the fast path: a pull request opened or retargeted, and a ruleset or
//      branch-protection change on the host, enqueue a refresh (`githubWebhookService`).
//      The App may not subscribe to the two setting events, so this is NOT the guarantee;
//   2. THE SWEEP is: `refreshStale` runs on the 5-minute pull-request reconcile tick and
//      re-reads every branch an open delivering pull request targets whose last attempt
//      is older than `BRANCH_APPROVAL_TTL_MS`. A changed setting therefore reaches Motir
//      within `BRANCH_APPROVAL_TTL_MS` + `BRANCH_APPROVAL_SWEEP_INTERVAL_MS` (20 minutes)
//      with nobody acting in Motir, plus the time one pass takes.
//
// ── Failure ─────────────────────────────────────────────────────────────────────
// A host answer is recorded as what it is: `required` / `none` from a read, `unreadable`
// from a definite refusal (permission, gone). A NON-answer — a throttle, a timeout, an
// unreachable host, a 5xx — records nothing but the attempt: the number already known is
// KEPT, and the row is not asked again until it is stale again, so a failing host is not
// hammered. Nothing here throws into the action that asked.

/** How long a branch's stored answer is trusted before it is read again. */
export const BRANCH_APPROVAL_TTL_MS = 15 * 60_000;

/** The reconcile tick that runs {@link githubBranchApprovalService.refreshStale}
 *  (`PULL_REQUEST_RECONCILE_CRON`), in ms — the second term of the freshness bound. */
export const BRANCH_APPROVAL_SWEEP_INTERVAL_MS = 5 * 60_000;

/** The longest a setting changed on the host can go unseen, with no webhook. */
export const BRANCH_APPROVAL_FRESHNESS_BOUND_MS =
  BRANCH_APPROVAL_TTL_MS + BRANCH_APPROVAL_SWEEP_INTERVAL_MS;

/** Branches one sweep pass reads at most — each is two host calls. */
export const BRANCH_APPROVAL_SWEEP_BATCH = 50;

export interface BranchTargetRef {
  repoId: string;
  branch: string;
}

/** `repoId` + branch as a map key. A NUL cannot appear in either. */
export function branchApprovalKey(repoId: string, branch: string): string {
  return `${repoId}\u0000${branch}`;
}

/** The dedup bucket of a page-read refresh: one read per branch per five minutes, however
 *  many pages noticed the stored answer was stale in that time. */
export function approvalOccasion(now: Date = new Date()): string {
  return `read-${Math.floor(now.getTime() / BRANCH_APPROVAL_SWEEP_INTERVAL_MS)}`;
}

/** One stored row → the DTO. Absent is `unknown`, never `none`. */
export function toRequiredApprovalsDto(
  row: Pick<GithubBranchApprovalRule, 'state' | 'requiredCount'> | undefined,
): RequiredApprovalsDto {
  if (!row) return { state: 'unknown' };
  if (row.state === 'required') {
    // A `required` row with no count cannot be written; read it as not known.
    return row.requiredCount && row.requiredCount > 0
      ? { state: 'required', count: row.requiredCount }
      : { state: 'unknown' };
  }
  return { state: row.state };
}

export type RefreshOutcome =
  /** The host answered and the row says so. */
  | 'refreshed'
  /** The host gave no answer; the number already known was kept. */
  | 'kept'
  /** Nothing to read: the repository is gone, not on GitHub, or the provider cannot. */
  | 'skipped';

export interface ApprovalRowLike {
  repoId: string;
  baseRef: string | null;
  state: string;
  merged: boolean;
}

export const githubBranchApprovalService = {
  /**
   * Read the stored answer for the branches these pull requests target — storage only,
   * NEVER the host. Returns the answer by `(repo, branch)` and the OPEN pull requests'
   * branches that have none or whose answer is stale, for the caller to ask a refresh
   * of once its transaction is done. Run inside the caller's workspace context.
   */
  async readForRows(
    rows: readonly ApprovalRowLike[],
    tx: Prisma.TransactionClient,
    now: Date = new Date(),
  ): Promise<{ byBranch: Map<string, RequiredApprovalsDto>; due: BranchTargetRef[] }> {
    const refs = new Map<string, BranchTargetRef>();
    const open = new Set<string>();
    for (const row of rows) {
      if (row.baseRef === null) continue;
      const key = branchApprovalKey(row.repoId, row.baseRef);
      refs.set(key, { repoId: row.repoId, branch: row.baseRef });
      if (row.state === 'open' && !row.merged) open.add(key);
    }
    const stored = await githubBranchApprovalRuleRepository.listForBranches([...refs.values()], tx);
    const byRow = new Map(stored.map((r) => [branchApprovalKey(r.repoId, r.branch), r]));
    const byBranch = new Map<string, RequiredApprovalsDto>();
    const due: BranchTargetRef[] = [];
    for (const [key, ref] of refs) {
      const row = byRow.get(key);
      byBranch.set(key, toRequiredApprovalsDto(row));
      const stale = !row || now.getTime() - row.attemptedAt.getTime() >= BRANCH_APPROVAL_TTL_MS;
      if (stale && open.has(key)) due.push(ref);
    }
    return { byBranch, due };
  },

  /**
   * Ask for these branches to be read — one job event each, deduplicated per branch per
   * `occasion` (so a board of thirty pull requests into `main` is one read). POST-commit
   * and best-effort: `sendEvent` swallows a transport failure, and this swallows the rest,
   * because the page that asked must never fail on it (the sweep is the backstop).
   */
  async requestRefreshes(
    workspaceId: string,
    refs: readonly BranchTargetRef[],
    occasion: string,
  ): Promise<void> {
    for (const ref of refs) {
      try {
        await sendEvent('github-branch-approvals/refresh.requested', {
          workspaceId,
          repoId: ref.repoId,
          branch: ref.branch,
          idempotencyKey: `${ref.repoId}:${ref.branch}:${occasion}`,
        });
      } catch (err) {
        console.warn('[githubBranchApprovalService] could not request a refresh', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  },

  /**
   * Read one branch from the host and store the answer — the one place the host is asked.
   * Never throws for the host's behaviour: a non-answer keeps what is known.
   */
  async refreshBranch(
    input: { workspaceId: string; repoId: string; branch: string },
    now: Date = new Date(),
  ): Promise<RefreshOutcome> {
    const provider = getGitProvider('github');
    if (typeof provider.readRequiredApprovals !== 'function') return 'skipped';
    const repo = await withWorkspaceServiceContext(input.workspaceId, (tx) =>
      githubRepoRepository.findWithInstallation(input.repoId, tx),
    );
    if (!repo || repo.provider !== 'github') return 'skipped';

    const ref = { repoId: input.repoId, branch: input.branch };
    let read: Awaited<ReturnType<NonNullable<typeof provider.readRequiredApprovals>>>;
    try {
      read = await provider.readRequiredApprovals({
        installationId: repo.installation.installationId,
        owner: repo.owner,
        name: repo.name,
        branch: input.branch,
      });
    } catch (err) {
      // A non-answer: keep the number already known and note the attempt, so a failing
      // host is not asked again until the row is stale again. Anything that is not the
      // seam's own non-answer (a failed token mint) is the same to a reader.
      if (!(err instanceof MergeChangeRequestError)) {
        console.warn('[githubBranchApprovalService] the approval read failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await withWorkspaceServiceContext(input.workspaceId, async (tx) => {
        const moved = await githubBranchApprovalRuleRepository.touchAttempt(ref, now, tx);
        // Nothing known and nothing answered: write the honest "could not be read" row,
        // so the attempt is remembered and the branch is not asked again every tick.
        if (moved === 0) {
          await githubBranchApprovalRuleRepository.upsertRead(
            {
              workspaceId: input.workspaceId,
              ...ref,
              state: 'unreadable',
              requiredCount: null,
              readAt: now,
              attemptedAt: now,
            },
            tx,
          );
        }
      });
      return 'kept';
    }

    const state =
      read.outcome === 'required' ? 'required' : read.outcome === 'none' ? 'none' : 'unreadable';
    const requiredCount = read.outcome === 'required' ? read.count : null;
    const changed = await withWorkspaceServiceContext(input.workspaceId, async (tx) => {
      const before = await githubBranchApprovalRuleRepository.findByRepoAndBranch(ref, tx);
      await githubBranchApprovalRuleRepository.upsertRead(
        {
          workspaceId: input.workspaceId,
          ...ref,
          state,
          requiredCount,
          readAt: now,
          attemptedAt: now,
        },
        tx,
      );
      return !before || before.state !== state || before.requiredCount !== requiredCount;
    });
    if (changed) await githubBranchApprovalService.reevaluateReviews(input.workspaceId, ref);
    return 'refreshed';
  },

  /**
   * THE NUMBER CHANGED (MOTIR-13013): a review gate waiting on approvals GitHub already
   * gave may now be answered — fewer are required — and the review state follows by itself,
   * since it reads the stored number. Run once per CHANGED branch, after its row committed;
   * best-effort, because the sweep and the next review event evaluate again.
   */
  async reevaluateReviews(workspaceId: string, ref: BranchTargetRef): Promise<void> {
    try {
      const ids = await withWorkspaceServiceContext(workspaceId, (tx) =>
        githubPullRequestRepository.listOpenDeliveredIdsForBranch(ref, tx),
      );
      // Lazy: the evaluator reads this service for the number, so a static import cycles.
      const { evaluateForPullRequest } = await import('./pullRequestReviewSync');
      for (const id of ids) await evaluateForPullRequest(id, workspaceId);
    } catch (err) {
      console.warn('[githubBranchApprovalService] re-evaluating reviews failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  /**
   * A ruleset or branch-protection change on the host: re-read every branch of that
   * repository Motir holds an answer for (webhook arm). Returns how many were asked.
   */
  async requestRefreshForRepo(
    workspaceId: string,
    repoId: string,
    occasion: string,
  ): Promise<number> {
    const rows = await withWorkspaceServiceContext(workspaceId, (tx) =>
      githubBranchApprovalRuleRepository.listByRepo(repoId, tx),
    );
    await githubBranchApprovalService.requestRefreshes(
      workspaceId,
      rows.map((r) => ({ repoId: r.repoId, branch: r.branch })),
      occasion,
    );
    return rows.length;
  },

  /**
   * THE GUARANTEE (see the header): read every branch an open, delivering pull request
   * targets whose stored answer is missing or older than {@link BRANCH_APPROVAL_TTL_MS}.
   * Bounded by {@link BRANCH_APPROVAL_SWEEP_BATCH}; a branch that fails is counted, and
   * simply due again next pass.
   */
  async refreshStale(
    opts: { now?: Date; batchSize?: number } = {},
  ): Promise<{ examined: number; refreshed: number; kept: number; skipped: number }> {
    const now = opts.now ?? new Date();
    const summary = { examined: 0, refreshed: 0, kept: 0, skipped: 0 };
    const limit = opts.batchSize ?? BRANCH_APPROVAL_SWEEP_BATCH;
    let after: { repoId: string; branch: string } | undefined;
    // Walk every target in a stable order, a page at a time, until the batch is spent:
    // most targets are fresh and cost no host call, so one page may not reach a stale one.
    while (summary.examined < limit) {
      const cursor = after;
      const targets = await withSystemContext((tx) =>
        githubPullRequestRepository.listOpenDeliveredBranchTargets(limit * 10, tx, cursor),
      );
      if (targets.length === 0) break;
      for (const target of targets) {
        if (summary.examined >= limit) break;
        const row = await withWorkspaceServiceContext(target.workspaceId, (tx) =>
          githubBranchApprovalRuleRepository.findByRepoAndBranch(target, tx),
        );
        const fresh = row && now.getTime() - row.attemptedAt.getTime() < BRANCH_APPROVAL_TTL_MS;
        if (fresh) continue;
        summary.examined += 1;
        const outcome = await githubBranchApprovalService.refreshBranch(
          { workspaceId: target.workspaceId, repoId: target.repoId, branch: target.branch },
          now,
        );
        summary[outcome] += 1;
      }
      const last = targets[targets.length - 1]!;
      after = { repoId: last.repoId, branch: last.branch };
    }
    return summary;
  },
};
