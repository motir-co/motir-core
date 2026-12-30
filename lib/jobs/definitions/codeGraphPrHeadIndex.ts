import { handOffCodeGraphIndex, type CodeGraphIndexPullRequest } from '@/lib/ai/motirAiClient';
import { AI_PLAN_INDEX_PAUSE_REASON, type IndexPauseReason } from '@/lib/ciFleet/indexAllowance';
import { codeGraphHandoffSourceUrl } from '@/lib/codeGraph/sourceDoor';
import { getGitProvider, type ChangedFilesResult } from '@/lib/git';
import { readPullRequest } from '@/lib/github/pullRequestRead';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { aiPlanGateService } from '@/lib/services/aiPlanGateService';
import {
  requireCurrentIndexTarget,
  type IndexRepoInput,
  type IndexSkipReason,
  type IndexTarget,
} from '@/lib/services/codeGraphIndexService';
import { withSystemContext } from '@/lib/workspaces/context';
import { defineJob, type JobContext } from '../defineJob';
import { deferRun } from '../engine/defer';
import {
  INDEX_HANDOFF_PLAN_UNKNOWN_RETRY_MS,
  INDEX_HANDOFF_REGISTRATION_RETRY_MS,
  type IndexHandoffMemo,
  type PushFallbackReason,
} from '../indexHandoffSteps';
import type { JobServices } from '../services';
import type { CodeGraphPrHeadIndexData } from '../types';
import { CODE_GRAPH_FORWARD_DEADLINE_MS, codeGraphForwardWaitMs } from './codeGraphForward';

// THE PULL-REQUEST HEAD INDEX (MOTIR-12257 · story MOTIR-12250) —
// `system.code-graph-pr-head-index`.
//
// ONE same-repository pull request's head, handed to motir-ai for indexing on
// `opened`, `reopened`, `synchronize` and `ready_for_review`, never for a draft
// (`githubPrHeadIndexService`, MOTIR-13718). motir-codegraph writes it as a delta over
// the named previous commit; a head no delta can be computed for is a `refresh` of the
// branch, built whole under the branch's own ref.
//
//   step  resolve-target-v1   the default-branch run's target read (DB only); a
//                             no-op verdict ends the run with it
//   (unmemoized)              the row's stamped head; while there is none the run
//                             waits for the default branch's first index
//   step  pr-base-wait-started-v1   { startedAt } — only on a run that waits
//   step  pr-gates-v2         the allowance and the paid AI plan (an `unknown`
//                             answer defers from INSIDE the step)
//   step  pr-head-v3          the pull request read LIVE from the host: still open,
//                             not a draft, still same-repository, its head ref and
//                             head sha, and the host's time of that state
//   step  pr-head-diff-v2     the host's two listings between the stamped head and
//                             the live head, and the push-or-refresh decision over
//                             them
//   step  pr-handoff-v3       read the pull request once more, mint the URL at the
//                             head and hand off: ONE memo, holding only
//                             `{ jobId, commitSha, handedAt }`, or why nothing was
//                             handed off
//
// ⚠️ WHY THIS IS NOT `runIndexHandoffSteps`. That runner is built for ONE ref per
// repository and two of its steps belong to the DEFAULT BRANCH: it settles on
// `readCodeGraphIndexStatus`, whose `indexedCommit` is the default branch's (a
// branch head would never read as published and would time out), and on publish it
// stamps the row's `indexedHeadSha` — the head the next default-branch push is
// compared against. So this run asks the same gates and WRITES NONE of the row's
// index state: no claim, no pause, no lift, no stamp. It ends when
// motir-ai accepts the handoff; whether the head then publishes is the service's,
// observable through its reads.
//
// ⚠️ A PULL REQUEST NEVER SENDS A `first_index` (MOTIR-13710). A first index builds a
// repository's graph once, from its default branch, and is always keyed by that
// branch; motir-codegraph refuses one for any other. So a comparison that cannot be
// vouched for is a `refresh` of the branch, and a repository whose default branch has
// never published is WAITED for: with no commit to be a delta over, the head has no
// base yet, and the first index that is on its way will be one.
//
// ⚠️ THE WAIT COMES BEFORE THE LIVE READ, AND IS NOT MEMOIZED. It can last hours, and
// `pr-head-v3` is a memo: waiting after it would hand off the head as it was when the
// wait began, or a pull request closed since. So every pass re-reads the row, and only
// a pass that finds a stamped head goes on to read the pull request. A pass that keeps
// waiting asks the gates afresh, so a stopped organisation's run ends instead of
// waiting. The waits and the deadline are the forward job's
// (`codeGraphForwardWaitMs`): roughly doubling from 30 s to 30 min, for 24 hours; then
// the run ends `default_branch_not_indexed`, and the pull request's next push asks again.
//
// ⚠️ THE HEAD IS READ LIVE, NEVER TAKEN FROM THE DELIVERY. A redelivered or
// out-of-order `synchronize` hands off the host's CURRENT head, so an older delivery
// never sends an older commit as newer; a pull request closed before its run reads
// it hands off nothing, so a late run cannot re-index a branch the close retired. One
// converted back to a draft is the same (MOTIR-13718).
//
// ⚠️ THE HANDOFF NAMES ITS PULL REQUEST (MOTIR-13712). motir-codegraph indexes a branch
// that is not the default one only while it has an open pull request that is not a draft,
// and it learns that from this body: the number, `open`, whether it is a draft, and
// GitHub's own `updated_at`, which orders this report against the ones
// `system.code-graph-forward` sends. A close that reached the code graph first makes it
// refuse the handoff; that is the right end, so the run records it and does not retry.
// `pr-head-v3` is a memo, and the handoff can run long after it (retries, a registration
// deferral), so the handoff step reads the pull request again just before it sends and
// ends the run on one that is no longer open.
//
// ⚠️ A HEAD THAT MOVED SINCE THE MEMO IS NOT HANDED OFF (MOTIR-13766). That push has a run
// of its own, which does not wait for this one. The code graph keeps one waiting request
// per branch and the last to arrive wins, so sending the memo's commit after the newer
// run's would move the branch back. The same read before the handoff compares the head's
// ref and sha with the memo's, and a difference ends the run `head_moved`.
//
// ⚠️ THE CHANGED PATHS ARE TWO LISTINGS. GitHub's `listChangedFiles` is the
// three-dot `compare/{base}...{head}` — what `head` changed since it left `base`.
// For a default-branch push the stamped head is an ancestor and that is the whole
// difference; for a branch it is not: once `main` moves, the files `main` changed
// that the branch lacks are missing, and a delta written with that list would show
// `main`'s newer version as the branch's. Every path that differs between the two
// commits changed since their merge base on at least one side, so the union of both
// directions covers the whole difference (a superset is safe).
//
// ⚠️ THE SOURCE URL IS A BEARER SECRET TO THE CUSTOMER'S CODE. It is minted inside
// the handoff step and dropped before the step returns: it never enters a memo, the
// run's output, a log line or an error. The installation token the live read mints
// is dropped inside its step the same way.
//
// SYSTEM-scoped and `retryPolicy: 'idempotent'`, as the default-branch jobs are: a
// re-handed head is the same commit, and the service supersedes a queued duplicate
// of a ref as it does for pushes.

/** Why a run handed nothing off. */
export type PrHeadSkipReason =
  | IndexSkipReason
  | IndexPauseReason
  | 'not_open'
  | 'draft'
  | 'gone'
  | 'fork_head'
  | 'no_open_pull_request'
  /** The branch was pushed after the live read; the newer push's run hands it off. */
  | 'head_moved'
  /** The default branch published nothing in the whole wait (MOTIR-13710). */
  | 'default_branch_not_indexed';

/** What a finished run records. Never a URL or a token. */
export type CodeGraphPrHeadIndexResult =
  | { handed: false; reason: PrHeadSkipReason }
  | {
      handed: true;
      repoRef: string;
      pullRequestNumber: number;
      commitSha: string;
      kind: PrHeadComparison['kind'];
    };

/** The gates step's memo. */
export type PrHeadGates = { proceed: true } | { proceed: false; reason: IndexPauseReason };

/** The live read's memo. */
export type LivePullRequestHead =
  | { open: true; headRef: string; headSha: string; reportedAt: string }
  | { open: false; reason: NotLiveReason };

/** Why the live read ends the run. */
type NotLiveReason = 'not_open' | 'draft' | 'gone' | 'fork_head';

/** The handoff step's memo: the accepted job, or why nothing was handed off. */
export type PrHeadHandoff =
  | ({ handed: true } & IndexHandoffMemo)
  | { handed: false; reason: NotLiveReason | 'no_open_pull_request' | 'head_moved' };

/** The comparison step's memo: the push fields, or a refresh of the branch and why. */
export type PrHeadComparison =
  | { kind: 'push'; previousCommitSha: string; changedPaths: string[] }
  | { kind: 'refresh'; fallback: Exclude<PushFallbackReason, 'no_stamped_head'> };

/** No default-branch commit is indexed yet, so there is nothing to hand off over. */
export type PrHeadDeferral = { kind: 'defer'; fallback: 'no_stamped_head' };

/** One listing as the comparison sees it: the host's answer, a throw, or not asked. */
export type PrHeadListing = ChangedFilesResult | { threw: true } | null;

/** motir-codegraph accepts a commit only as 40 lowercase hex. */
const FULL_SHA = /^[0-9a-f]{40}$/;

/** The listings are asked only when the pair can be compared at all. */
const comparable = (stampedHead: string, head: string): boolean =>
  stampedHead !== head && FULL_SHA.test(stampedHead) && FULL_SHA.test(head);

/** Why one listing cannot be vouched for, or null when it is a clean answer. */
function listingFallback(
  listing: PrHeadListing,
): Exclude<PushFallbackReason, 'no_stamped_head'> | null {
  if (!listing || 'threw' in listing) return 'comparison_threw';
  if (listing.outcome !== 'ok') return listing.outcome;
  if (listing.truncated) return 'truncated';
  return null;
}

/**
 * THE PUSH-OR-REFRESH RULE for a pull request's head (MOTIR-12257, MOTIR-13710), pure,
 * so it is tested as a table.
 *
 * `stampedHead` is the repository row's `indexedHeadSha` — the default branch's last
 * published commit, WHATEVER the pull request's base: the two-direction listing makes
 * a delta over any indexed commit correct, so a stacked pull request is a push over
 * it too. It is a `push` only when that head is a full sha different from the head
 * and BOTH listings are clean (`ok`, untruncated); the changed paths are every file's
 * path plus each rename's previous path, from both, de-duplicated. Any other
 * comparison is a `refresh` of the branch, which the service builds whole — the safe
 * answer when the comparison is unknown. No stamped head at all is a `defer`: the
 * default branch's first index has not published, and a pull request never sends a
 * first index of its own.
 */
export function prHeadComparisonFor(
  stampedHead: string,
  head: string,
  forward: PrHeadListing,
  backward: PrHeadListing,
): PrHeadComparison;
export function prHeadComparisonFor(
  stampedHead: string | null,
  head: string,
  forward: PrHeadListing,
  backward: PrHeadListing,
): PrHeadComparison | PrHeadDeferral;
export function prHeadComparisonFor(
  stampedHead: string | null,
  head: string,
  /** `listChangedFiles(stampedHead, head)`: what the branch changed. */
  forward: PrHeadListing,
  /** `listChangedFiles(head, stampedHead)`: what the base moved on since. */
  backward: PrHeadListing,
): PrHeadComparison | PrHeadDeferral {
  if (stampedHead === null) return { kind: 'defer', fallback: 'no_stamped_head' };
  if (stampedHead === head) return { kind: 'refresh', fallback: 'head_unchanged' };
  if (!FULL_SHA.test(stampedHead) || !FULL_SHA.test(head)) {
    return { kind: 'refresh', fallback: 'sha_not_hex' };
  }
  const fallback = listingFallback(forward) ?? listingFallback(backward);
  if (fallback) return { kind: 'refresh', fallback };
  const paths = new Set<string>();
  for (const listing of [forward, backward] as ChangedFilesResult[]) {
    if (listing.outcome !== 'ok') continue;
    for (const file of listing.files) {
      paths.add(file.path);
      if (file.previousPath) paths.add(file.previousPath);
    }
  }
  return { kind: 'push', previousCommitSha: stampedHead, changedPaths: [...paths] };
}

type ResolvedTarget = Extract<IndexTarget, { indexed: true }>;

/** The default-branch run's input, from this payload's first five fields. */
function indexInputOf(data: CodeGraphPrHeadIndexData): IndexRepoInput {
  return {
    installationId: data.installationId,
    workspaceId: data.workspaceId,
    repoOwner: data.repoOwner,
    repoName: data.repoName,
    defaultBranch: data.defaultBranch,
  };
}

/** The repository row, under the system context — no workspace is bound in a job. */
function readRow(data: CodeGraphPrHeadIndexData, target: ResolvedTarget) {
  return withSystemContext((tx) =>
    githubRepoRepository.findConnectedByOrganizationAndName(
      target.organizationId,
      data.repoOwner,
      data.repoName,
      tx,
    ),
  );
}

/**
 * The gates step's body: the default-branch run's allowance and plan, asked the same
 * way. A stop writes NOTHING — the row's pause is the default-branch run's to write.
 * No size refusal stops it: motir-codegraph refuses no repository for its size
 * (MOTIR-12509).
 */
async function askGates(target: ResolvedTarget, services: JobServices): Promise<PrHeadGates> {
  const allowance = await services.codeGraphIndexAllowance.askIndexAllowance(target.organizationId);
  if (!allowance.proceed) return { proceed: false, reason: allowance.reason };
  const paid = await aiPlanGateService.hasPaidAiPlan(target.organizationId);
  if (paid === 'unknown') {
    deferRun(
      new Date(Date.now() + INDEX_HANDOFF_PLAN_UNKNOWN_RETRY_MS),
      'pull-request head index: the AI plan could not be read',
    );
  }
  if (paid !== true) return { proceed: false, reason: AI_PLAN_INDEX_PAUSE_REASON };
  return { proceed: true };
}

/**
 * The live read's body: the pull request as the host has it NOW. A read the host
 * cannot answer throws, unrecorded, so the idempotent retry asks again; a pull
 * request the host says is gone, closed, a draft or now a fork ends the run.
 */
async function readLiveHead(
  data: CodeGraphPrHeadIndexData,
  target: ResolvedTarget,
): Promise<LivePullRequestHead> {
  const { token } = await getGitProvider(target.providerId).mintInstallationToken(
    data.installationId,
    { owner: data.repoOwner },
  );
  const read = await readPullRequest(token, data.repoOwner, data.repoName, data.pullRequestNumber, {
    caller: 'codeGraphPrHeadIndex',
    installationId: data.installationId,
  });
  if (read.kind === 'gone') return { open: false, reason: 'gone' };
  const pr = read.pullRequest;
  if (pr['state'] !== 'open') return { open: false, reason: 'not_open' };
  if (pr['draft'] === true) return { open: false, reason: 'draft' };
  const head = record(pr['head']);
  const headRepoId = idOf(record(head?.['repo'])?.['id']);
  const baseRepoId = idOf(record(record(pr['base'])?.['repo'])?.['id']);
  if (!headRepoId || headRepoId !== baseRepoId) return { open: false, reason: 'fork_head' };
  const headRef = head?.['ref'];
  const headSha = head?.['sha'];
  if (
    typeof headRef !== 'string' ||
    headRef === '' ||
    typeof headSha !== 'string' ||
    !FULL_SHA.test(headSha)
  ) {
    throw new Error(
      `pull-request head index: ${target.repoRef}#${String(data.pullRequestNumber)} has no readable head ref or sha`,
    );
  }
  const reportedAt = pr['updated_at'];
  if (typeof reportedAt !== 'string' || Number.isNaN(Date.parse(reportedAt))) {
    throw new Error(
      `pull-request head index: ${target.repoRef}#${String(data.pullRequestNumber)} has no readable update time`,
    );
  }
  return { open: true, headRef, headSha, reportedAt };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function idOf(value: unknown): string | null {
  return typeof value === 'number' || typeof value === 'string' ? String(value) : null;
}

/**
 * The row's stamped head, or null when the run must end or wait (MOTIR-13710): while
 * the default branch has published nothing, each pass asks the gates again and defers,
 * until the deadline. Read outside any step, so a later pass sees a later stamp; a
 * throw is the idempotent retry's.
 */
async function awaitStampedHead(
  ctx: JobContext,
  data: CodeGraphPrHeadIndexData,
  target: ResolvedTarget,
  services: JobServices,
): Promise<{ stampedHead: string } | { stampedHead: null; reason: PrHeadSkipReason }> {
  const stampedHead = (await readRow(data, target))?.indexedHeadSha ?? null;
  if (stampedHead !== null) return { stampedHead };

  const gates = await askGates(target, services);
  if (!gates.proceed) return { stampedHead: null, reason: gates.reason };

  const { startedAt } = await ctx.step.run('pr-base-wait-started-v1', async () => ({
    startedAt: new Date().toISOString(),
  }));
  const elapsedMs = Date.now() - Date.parse(startedAt);
  if (elapsedMs < CODE_GRAPH_FORWARD_DEADLINE_MS) {
    return deferRun(
      new Date(Date.now() + codeGraphForwardWaitMs(elapsedMs)),
      "pull-request head index: the default branch's first index has not published yet",
    );
  }
  console.warn(
    `[code-graph-pr-head-index] ${target.repoRef}#${String(data.pullRequestNumber)}: the default branch was not indexed within ${String(CODE_GRAPH_FORWARD_DEADLINE_MS / 3_600_000)} hours; nothing handed off`,
  );
  return { stampedHead: null, reason: 'default_branch_not_indexed' };
}

/**
 * The comparison step's body: the host's two listings between the stamped head and
 * the live one, and the decision over them.
 *
 * ⚠️ IT NEVER THROWS. A listing that throws is a refresh — always a correct answer —
 * and the step records it, so a retry does not ask the host again for the same pair.
 * The fallback is logged once, with the repository and the reason.
 */
async function compareHead(
  data: CodeGraphPrHeadIndexData,
  target: ResolvedTarget,
  stampedHead: string,
  head: string,
): Promise<PrHeadComparison> {
  // Each listing catches its own throw, so one failing never hides the other's
  // answer from the rule — which then falls back on the failed one.
  const list = async (base: string, tip: string): Promise<PrHeadListing> => {
    try {
      return await getGitProvider(target.providerId).listChangedFiles(
        data.installationId,
        data.repoOwner,
        data.repoName,
        base,
        tip,
      );
    } catch {
      return { threw: true };
    }
  };
  let forward: PrHeadListing = null;
  let backward: PrHeadListing = null;
  if (comparable(stampedHead, head)) {
    forward = await list(stampedHead, head);
    backward = await list(head, stampedHead);
  }
  const comparison = prHeadComparisonFor(stampedHead, head, forward, backward);
  if (comparison.kind === 'refresh') {
    console.warn(
      `[code-graph-pr-head-index] ${target.repoRef}#${String(data.pullRequestNumber)}: handed off as a refresh (${comparison.fallback})`,
    );
  }
  return comparison;
}

/**
 * The handoff step's body: read the pull request again, end the run if it is no
 * longer open or its head is no longer the one compared, then mint the source URL AT
 * the head and hand off a branch head. The URL is the code-graph source door
 * (MOTIR-12694), which the worker resolves to a fresh archive link when it claims the
 * job. The URL lives only in this function's scope; a `429 rate_limited` answer defers
 * from inside the step, unrecorded, so the next pass mints afresh.
 */
async function handOff(
  data: CodeGraphPrHeadIndexData,
  target: ResolvedTarget,
  live: Extract<LivePullRequestHead, { open: true }>,
  comparison: PrHeadComparison,
): Promise<PrHeadHandoff> {
  // `live` is a memo that a retry or a deferral can make hours old.
  const now = await readLiveHead(data, target);
  if (!now.open) return { handed: false, reason: now.reason };
  if (now.headSha !== live.headSha || now.headRef !== live.headRef) {
    return { handed: false, reason: 'head_moved' };
  }
  const pullRequest: CodeGraphIndexPullRequest = {
    number: data.pullRequestNumber,
    state: 'open',
    // The live read ends the run on a draft.
    draft: false,
    reportedAt: now.reportedAt,
  };
  const sourceUrl = await codeGraphHandoffSourceUrl({
    provider: target.providerId,
    installationId: data.installationId,
    owner: data.repoOwner,
    name: data.repoName,
    commit: live.headSha,
  });
  const answer = await handOffCodeGraphIndex({
    coreOrganizationId: target.organizationId,
    coreWorkspaceId: data.workspaceId,
    coreProjectId: target.anchorProjectId,
    repoRef: target.repoRef,
    ...(comparison.kind === 'push'
      ? {
          kind: 'push' as const,
          previousCommitSha: comparison.previousCommitSha,
          changedPaths: comparison.changedPaths,
        }
      : { kind: 'refresh' as const }),
    commitSha: live.headSha,
    ref: live.headRef,
    sourceUrl,
    isDefaultBranch: false,
    pullRequest,
  });
  if (answer.outcome === 'registration_in_progress') {
    deferRun(
      new Date(Date.now() + INDEX_HANDOFF_REGISTRATION_RETRY_MS),
      'pull-request head index: the repository is being registered by another request',
    );
  }
  if (answer.outcome === 'no_open_pull_request') {
    return { handed: false, reason: answer.outcome };
  }
  return {
    handed: true,
    jobId: answer.jobId,
    commitSha: live.headSha,
    handedAt: new Date().toISOString(),
  };
}

export const codeGraphPrHeadIndex = defineJob(
  {
    id: 'system.code-graph-pr-head-index',
    retryPolicy: 'idempotent',
  },
  async (ctx, services): Promise<CodeGraphPrHeadIndexResult> => {
    const data = ctx.event.data as CodeGraphPrHeadIndexData;
    const input = indexInputOf(data);

    const target = requireCurrentIndexTarget(
      await ctx.step.run('resolve-target-v1', () => services.codeGraph.resolveIndexTarget(input)),
    );
    if (!target.indexed) return { handed: false, reason: target.reason };

    const base = await awaitStampedHead(ctx, data, target, services);
    if (base.stampedHead === null) return { handed: false, reason: base.reason };
    const { stampedHead } = base;

    const gates = await ctx.step.run('pr-gates-v2', () => askGates(target, services));
    if (!gates.proceed) return { handed: false, reason: gates.reason };

    const live = await ctx.step.run('pr-head-v3', () => readLiveHead(data, target));
    if (!live.open) return { handed: false, reason: live.reason };

    const comparison = await ctx.step.run('pr-head-diff-v2', () =>
      compareHead(data, target, stampedHead, live.headSha),
    );

    const handed = await ctx.step.run('pr-handoff-v3', () =>
      handOff(data, target, live, comparison),
    );
    if (!handed.handed) return { handed: false, reason: handed.reason };

    return {
      handed: true,
      repoRef: target.repoRef,
      pullRequestNumber: data.pullRequestNumber,
      commitSha: handed.commitSha,
      kind: comparison.kind,
    };
  },
);
