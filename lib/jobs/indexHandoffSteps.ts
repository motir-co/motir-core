import {
  handOffCodeGraphIndex,
  readCodeGraphIndexStatus,
  type CodeGraphIndexStatus,
} from '@/lib/ai/motirAiClient';
import { AI_PLAN_INDEX_PAUSE_REASON } from '@/lib/ciFleet/indexAllowance';
import {
  CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS,
  codeGraphHandoffSourceUrl,
} from '@/lib/codeGraph/sourceDoor';
import { getGitProvider, type ChangedFilesResult } from '@/lib/git';
import type { CommitComparison } from '@/lib/git/types';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { CODE_GRAPH_HANDOFF_INDEXED_BY } from '@/lib/repositories/jobRunRepository';
import { aiPlanGateService } from '@/lib/services/aiPlanGateService';
import { codeGraphOffboardingService } from '@/lib/services/codeGraphOffboardingService';
import {
  requireCurrentIndexTarget,
  type IndexRepoInput,
  type IndexRepoResult,
  type IndexTarget,
} from '@/lib/services/codeGraphIndexService';
import { withSystemContext } from '@/lib/workspaces/context';
import { deferRun } from './engine/defer';
import type { JobContext } from './defineJob';
import {
  claimIndexingRepo,
  liftIndexingPause,
  pauseIndexingRepo,
  settleIndexingRepo,
  type IndexFleetJobId,
} from './indexRepoRow';
import type { JobServices } from './services';

// THE INDEX HANDOFF — `system.code-graph-index` and `system.code-graph-refresh`
// since MOTIR-11883 (story MOTIR-11022).
//
// motir-core no longer boots an indexer container. Both jobs hand motir-ai the
// repository at its live default-branch head, with a pre-signed source URL minted
// AT that commit, and motir-ai — motir-codegraph's only client — starts the
// service's job. The run then polls motir-ai's status route until the service
// published, refused or failed that commit.
//
//   step  resolve-target-v2     DB reads only, unchanged from the fleet path
//     ↓   (the three no-op verdicts and `provider_cannot_index` return here)
//   step  index-allowance       the internal index allowance, memoized
//   step  index-ai-plan         the paid-AI-plan gate, memoized (an `unknown`
//                               answer defers from INSIDE the step, so it is
//                               never recorded and the next pass asks again)
//         claim the repository row (best effort, as before)
//   step  index-head-v1         read the live default-branch head, once per run
//   step  index-push-diff-v1    a PUSH-caused refresh only (MOTIR-11884): the stamped
//                               head, the host's changed paths between it and the
//                               head, and the push-or-refresh decision over them
//   step  index-handoff-v1      read the head AGAIN, mint the URL at it and hand off:
//                               ONE memo, holding only `{ jobId, commitSha, handedAt }`
//         ONE status read per pass, then settle or defer
//   step  index-baseline-v1     the commit already indexed when the handoff was made,
//                               read off the FIRST pass's status (MOTIR-13145)
//   step  index-supersede-check-v1:<commit>
//                               ANOTHER commit published: is it newer than the handed
//                               one? Asked of the host once per commit (MOTIR-13501)
//   step  cancel-offboarding    on the published arm only
//
// ⚠️ ONLY THE SIDE EFFECT IS CHECKPOINTED, NEVER THE WAIT
// (`docs/decisions/job-queue-foundation.md` §13). A deferral re-runs the handler
// from the top and only memoized calls are skipped, so the handoff MUST be a step —
// that is what stops a deferred pass handing the same commit off again — and the
// status read must NOT be one, or the first `still running` answer would be frozen
// forever. Each pass therefore costs a few memo reads and ONE status read: N passes
// are N reads.
//
// ⚠️ THE HEAD IS ITS OWN STEP, AHEAD OF THE HANDOFF (MOTIR-11884). The comparison
// sits between the two because it needs a head and must be memoized apart from the
// handoff: a handoff deferred by the registration retry re-runs, and the comparison
// must not be asked twice for the same pair.
//
// ⚠️ AND THE HANDOFF READS THE HEAD AGAIN (MOTIR-13769). A deferral or a retry makes
// the head memo old, and a push made since has its own run, which does not wait for
// this one: handing the memo's commit off after that run's moved the graph BACK to
// the older commit. So every try hands off the head as it is THEN. When it moved, the
// run takes the newer commit as its own: it is compared, minted, handed off, waited
// for and stamped, all through the handoff memo's `commitSha`. The run does not end
// there instead, because nothing else is certain to index that commit (the push's
// enqueue is best effort) and a first index has steps of its own to finish. Handing
// off a commit the push's run handed too is safe: the service keeps one waiting job
// per ref, and a commit indexed twice is the same graph.
//
// ⚠️ THE SOURCE URL IS A BEARER SECRET TO THE CUSTOMER'S CODE. It is computed
// inside the handoff step and dropped before the step returns, so it never enters a
// `job_step` memo, the `job_run` output, a log line or an error message.
//
// ⚠️ THE LEDGER CONTRACT DOES NOT MOVE (`docs/decisions/code-graph-index-fleet.md`
// §6). A published commit is ONE `succeeded` row with ONE `output.repoRef`, now
// beside `output.indexedBy: 'motir-codegraph'`, which tells a handoff-written row
// from an old-fleet one. A refusal or a pause succeeds with no `repoRef`; a failure
// THROWS, so `defineJob` writes no succeeded row for a repository nothing indexed.

/** Between two status reads. A chosen default, not a measurement. */
export const INDEX_HANDOFF_POLL_INTERVAL_MS = 5_000;

/** How long a handed commit may take to settle once motir-codegraph is working on it.
 *  The old container's own budget; the service's targets are 60 s for a small push and
 *  10 min for a motir-core-sized first index. Time spent in the service's queue does
 *  not count ({@link handoffOverdue}). */
export const INDEX_HANDOFF_DEADLINE_MS = 30 * 60_000;

/**
 * The ABSOLUTE bound on one handoff's wait, from the handoff (MOTIR-13074): past it
 * the run ends `timed_out` whatever the status shows.
 *
 * The source address the handoff carries verifies for
 * {@link CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS}; a job that starts after that cannot
 * fetch the commit at all, and a job that started at the address's last moment has
 * had its own {@link INDEX_HANDOFF_DEADLINE_MS} by the end of this bound. So a handoff
 * still unsettled here can no longer be published by the job it handed, and waiting
 * longer only keeps the repository reading `indexing`.
 */
export const INDEX_HANDOFF_MAX_WAIT_MS =
  CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS * 1000 + INDEX_HANDOFF_DEADLINE_MS;

/**
 * The job kinds that can PUBLISH a commit: motir-codegraph's request kinds
 * (`REQUEST_KINDS`, `src/db/indexJobs.ts`). Its status shows a maintenance job — a
 * `release`, an `ingest_scip_upload`, a `compact`, … — in `inProgressJob` too, with
 * a null commit (its `docs/api-contract.md` § `inProgressJob`), and such a job
 * publishes nothing, so it never stands for indexing work in progress.
 */
export const INDEXING_JOB_KINDS: ReadonlySet<string> = new Set(['first_index', 'push', 'refresh']);

/** The status's in-progress job when it is indexing work; null for none or for a
 *  maintenance job. */
export function indexingJobOf(
  status: Pick<CodeGraphIndexStatus, 'inProgressJob'>,
): CodeGraphIndexStatus['inProgressJob'] {
  const job = status.inProgressJob;
  return job !== null && INDEXING_JOB_KINDS.has(job.kind) ? job : null;
}

/** Between two status reads once the handoff is older than the deadline and still
 *  waits its turn: a long queue moves in minutes, not seconds. */
export const INDEX_HANDOFF_QUEUED_POLL_INTERVAL_MS = 30_000;

/** The pause before re-handing while another call holds the registration claim. */
export const INDEX_HANDOFF_REGISTRATION_RETRY_MS = 3_000;

/** The pause before re-asking a plan gate that could not answer. */
export const INDEX_HANDOFF_PLAN_UNKNOWN_RETRY_MS = 30_000;

/** The pause before re-asking a git host that could not compare a published commit with
 *  the handed one (MOTIR-13501): a host that is down is not asked at every poll. */
export const INDEX_HANDOFF_COMPARE_RETRY_MS = 60_000;

/**
 * A handed-off index that did not publish: the service failed the handed commit, or
 * the handoff is overdue ({@link handoffOverdue}).
 *
 * ⚠️ IT THROWS RATHER THAN RETURNING A DIMINISHED RESULT, for the ledger contract:
 * `defineJob` writes `output` only on success, so the throw is what keeps a
 * `succeeded` row claiming the repository indexed out of the ledger.
 */
export class IndexHandoffFailedError extends Error {
  readonly code = 'INDEX_HANDOFF_FAILED' as const;
  constructor(
    readonly repoRef: string,
    readonly commitSha: string,
    /** The service's failure reason, or `timed_out`. */
    readonly reason: string,
    detail: string,
  ) {
    super(`Indexing ${repoRef} at ${commitSha} failed (${reason}): ${detail}`);
    this.name = 'IndexHandoffFailedError';
  }
}

/** What the handoff step records: no URL, ever. */
export interface IndexHandoffMemo {
  jobId: string;
  commitSha: string;
  /** ISO instant of the handoff; the deadline is measured from it, or from the start
   *  of the service's job when that is later. */
  handedAt: string;
}

/**
 * A FAILED FIRST INDEX THE CODE PAGE RESUMED (MOTIR-12758): the commit motir-ai's
 * resume queued, and when. The run hands nothing off — the resume was the handoff,
 * made by `codeGraphFirstIndexResumeService` — and only waits for that commit, so
 * the repository reads `indexing` while it runs and its graph is stamped when it
 * publishes, exactly as a first index's own run would.
 */
export interface IndexResumeWatch {
  commitSha: string;
  /** ISO instant of the resume; the deadline and a failure's recency count from it. */
  resumedAt: string;
}

/** What caused a refresh, from its payload: only the push webhooks say `push`. */
export interface IndexHandoffOptions {
  refreshCause?: 'push' | undefined;
  /** Set only on a first index's run that watches a resume (MOTIR-12758). */
  resume?: IndexResumeWatch | undefined;
}

/** The kind-specific fields of one handoff body. */
export type HandoffKindFields =
  | { kind: 'first_index' | 'refresh' }
  | { kind: 'push'; previousCommitSha: string; changedPaths: string[] };

/** Why a push-caused run was handed off as a refresh instead. */
export type PushFallbackReason =
  | 'no_stamped_head'
  | 'head_unchanged'
  | 'sha_not_hex'
  | 'no_such_ref'
  | 'not_connected'
  | 'revoked'
  | 'too_large'
  | 'host_error'
  | 'truncated'
  | 'comparison_threw';

/** The comparison step's memo: the push fields, or the refresh and why. */
export type PushComparison =
  | { kind: 'push'; previousCommitSha: string; changedPaths: string[] }
  | { kind: 'refresh'; fallback: PushFallbackReason };

/** motir-codegraph accepts a commit only as 40 lowercase hex. */
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * THE PUSH-OR-REFRESH RULE (MOTIR-11884), pure, so it is tested as a table.
 *
 * A push is handed off as `kind: push` only when motir-core can vouch for the
 * comparison: a stamped head that differs from the head, both full SHAs, and an
 * `ok`, untruncated listing between them. Anything else is a `refresh`, which the
 * service treats as a whole-tree index — the safe answer when the comparison is
 * unknown. The changed paths are every file's path plus each rename's previous path,
 * de-duplicated, so a moved file's old path is named too; an empty list is a valid
 * push ("changed nothing" is a real answer).
 */
export function pushComparisonFor(
  stampedHead: string | null,
  head: string,
  listing: ChangedFilesResult | { threw: true } | null,
): PushComparison {
  if (!stampedHead) return { kind: 'refresh', fallback: 'no_stamped_head' };
  if (stampedHead === head) return { kind: 'refresh', fallback: 'head_unchanged' };
  if (!FULL_SHA.test(stampedHead) || !FULL_SHA.test(head)) {
    return { kind: 'refresh', fallback: 'sha_not_hex' };
  }
  if (!listing || 'threw' in listing) return { kind: 'refresh', fallback: 'comparison_threw' };
  if (listing.outcome !== 'ok') return { kind: 'refresh', fallback: listing.outcome };
  if (listing.truncated) return { kind: 'refresh', fallback: 'truncated' };
  const paths = new Set<string>();
  for (const file of listing.files) {
    paths.add(file.path);
    if (file.previousPath) paths.add(file.previousPath);
  }
  return { kind: 'push', previousCommitSha: stampedHead, changedPaths: [...paths] };
}

/** The comparison is asked only when the pair can be compared at all. */
const comparable = (stampedHead: string | null, head: string): stampedHead is string =>
  stampedHead !== null && stampedHead !== head && FULL_SHA.test(stampedHead) && FULL_SHA.test(head);

/**
 * Drive ONE repository's index through motir-ai's handoff. Returns the ledger's
 * {@link IndexRepoResult}, or throws {@link IndexHandoffFailedError}.
 */
export async function runIndexHandoffSteps(
  ctx: JobContext,
  services: JobServices,
  input: IndexRepoInput,
  /** The job driving this run: it picks the handoff kind, and the indexing claim
   *  resolves its ledger row by it (MOTIR-9454). */
  jobId: IndexFleetJobId,
  options: IndexHandoffOptions = {},
): Promise<IndexRepoResult> {
  // Unchanged from the fleet path, id and all: DB reads only, narrowed rather than
  // cast (MOTIR-5020).
  const target = requireCurrentIndexTarget(
    await ctx.step.run('resolve-target-v2', () => services.codeGraph.resolveIndexTarget(input)),
  );
  if (!target.indexed) return target;

  // ⚠️ BOTH GATES BEFORE ANYTHING IS CLAIMED OR SENT. A stop is a recorded pause and
  // a succeeded no-op with no `repoRef`, which the catch-up sweep re-asks.
  const allowance = await ctx.step.run('index-allowance', () =>
    services.codeGraphIndexAllowance.askIndexAllowance(target.organizationId),
  );
  if (!allowance.proceed) {
    await pauseIndexingRepo(target.repoRef, target.organizationId, allowance.reason);
    return { indexed: false, reason: allowance.reason };
  }
  // There is no admission step to answer `ai_plan_required` any more, so the plan is
  // asked directly. An `unknown` answer defers INSIDE the step: a thrown step is not
  // recorded, so the next pass asks again rather than replaying "unknown" forever.
  const plan = await ctx.step.run('index-ai-plan', async () => {
    const paid = await aiPlanGateService.hasPaidAiPlan(target.organizationId);
    if (paid === 'unknown') {
      deferRun(
        new Date(Date.now() + INDEX_HANDOFF_PLAN_UNKNOWN_RETRY_MS),
        'index handoff: the AI plan could not be read',
      );
    }
    return { paid: paid === true };
  });
  if (!plan.paid) {
    await pauseIndexingRepo(target.repoRef, target.organizationId, AI_PLAN_INDEX_PAUSE_REASON);
    return { indexed: false, reason: AI_PLAN_INDEX_PAUSE_REASON };
  }
  await liftIndexingPause(target.repoRef);

  // The ledger-row claim (MOTIR-9454), best effort and idempotent per pass. Its
  // stored-head answer is not used: the head the run waits for is read live below.
  await claimIndexingRepo(
    ctx,
    target.repoRef,
    { organizationId: target.organizationId, workspaceId: input.workspaceId },
    { functionId: jobId, eventId: ctx.event.id ?? ctx.runId },
  );

  // ⚠️ A RESUME IS NOT HANDED OFF AGAIN (MOTIR-12758). A fresh `first_index` handoff
  // at the head would start the index over from its download, which is the work the
  // resume exists to keep; the resume already queued the commit's remaining stages.
  const resume = options.resume;
  const handed =
    resume !== undefined
      ? await ctx.step.run('index-resume-watch-v1', () => resumeMemo(resume))
      : await handOffAtHead(ctx, input, target, jobId, options);

  const status = await readCodeGraphIndexStatus({
    coreOrganizationId: target.organizationId,
    repoRef: target.repoRef,
  });
  // ⚠️ WHAT WAS ALREADY INDEXED WHEN THE PUSH WAS HANDED (MOTIR-13145). A re-publish
  // of that same commit — a compaction — is published "after the handoff" without being
  // a newer commit, so {@link settledOutcome} must know which commit is the old one. A
  // resume watch made no handoff of its own and has none.
  const baseline =
    resume !== undefined
      ? null
      : await ctx.step.run('index-baseline-v1', () => baselineOf(status, handed));
  const settled = settledOutcome(status, {
    ...handed,
    ...(baseline?.known ? { indexedAtHandoff: baseline.commit } : {}),
  });

  // ⚠️ ANOTHER COMMIT SETTLES THIS RUN ONLY WHEN IT IS NEWER (MOTIR-13501).
  let supersededBy: string | null = null;
  if (settled.kind === 'other_published') {
    const newer = await supersedesHanded(
      ctx,
      input,
      target,
      handed.commitSha,
      settled.publishedCommit,
    );
    if (newer === 'unknown') {
      return waitOrTimeOut(target.repoRef, handed, status, INDEX_HANDOFF_COMPARE_RETRY_MS);
    }
    if (newer) supersededBy = settled.publishedCommit;
  }

  if (settled.kind === 'published' || supersededBy !== null) {
    // ⚠️ THE STAMP IS WHAT WAS PUBLISHED. A superseded handoff's own commit never
    // was, so stamping it would make the next push compare against a graph that does
    // not exist; the newer published head is the graph that does.
    const publishedCommit = supersededBy ?? handed.commitSha;
    await settleIndexingRepo(target.repoRef, target.organizationId, publishedCommit);
    await ctx.step.run('cancel-offboarding', async () => ({
      cancelled: await codeGraphOffboardingService.cancelQuietly({
        coreWorkspaceId: input.workspaceId,
        coreProjectIds: [target.anchorProjectId],
        repoRefs: [target.repoRef],
      }),
    }));
    return {
      indexed: true,
      repoRef: target.repoRef,
      projectsIndexed: 1,
      indexedBy: CODE_GRAPH_HANDOFF_INDEXED_BY,
      ...(supersededBy !== null ? { supersededBy } : {}),
    };
  }
  if (settled.kind === 'failed') {
    throw new IndexHandoffFailedError(
      target.repoRef,
      handed.commitSha,
      settled.reason,
      settled.message,
    );
  }

  return waitOrTimeOut(target.repoRef, handed, status);
}

/** The baseline step's memo: the commit indexed when the handoff was made. */
export interface IndexBaselineMemo {
  /** False when the first status already shows a publish after the handoff, so the
   *  indexed commit it names may be the handed push's overtaker rather than the old one. */
  known: boolean;
  commit: string | null;
}

/**
 * The commit the repository was indexed at when this run handed off, read off the
 * status of the run's first pass, a few seconds after the handoff.
 *
 * ⚠️ IT IS KNOWN ONLY WHEN THAT COMMIT WAS PUBLISHED BEFORE THE HANDOFF. One published
 * after it may be a newer commit that overtook the handed push, and recording it as the
 * baseline would keep the run waiting for a commit that never comes. Unknown falls back
 * to the rule without a baseline.
 */
function baselineOf(status: CodeGraphIndexStatus, handed: IndexHandoffMemo): IndexBaselineMemo {
  const indexed = status.indexedCommit;
  if (indexed === null) return { known: true, commit: null };
  if (Date.parse(indexed.publishedAt) > Date.parse(handed.handedAt)) {
    return { known: false, commit: null };
  }
  return { known: true, commit: indexed.commit };
}

/** The supersede check's memo: whether the published commit is newer than the handed one. */
export interface SupersedeCheckMemo {
  newer: boolean;
}

/**
 * Whether `published` — a commit other than the handed one, published after the
 * handoff — takes the handed commit's place (MOTIR-13501).
 *
 * ⚠️ PUBLISHED LATER IS NOT NEWER. A push handed off while the previous one is still
 * queued sees that previous one publish first. Settling on it stamped an older commit
 * and ended the run, so the handed commit's own publish reached nobody and the
 * repository read stale until the next push. It supersedes when it is the row's CURRENT
 * default-branch head (which also covers a branch moved back to an earlier commit), or
 * when the host says it descends from the handed commit.
 *
 * The row is read on every pass, because a push moves it while the run waits. The host
 * is asked in a step per published commit, because its answer about two commits does not
 * change. ⚠️ ONLY AN ANSWER IS RECORDED: a host that could not answer throws out of the
 * step, which records nothing, and this answers `unknown`, so a later pass asks again.
 * The caller spaces the asks and keeps the {@link handoffOverdue} bound.
 */
async function supersedesHanded(
  ctx: JobContext,
  input: IndexRepoInput,
  target: Extract<IndexTarget, { indexed: true }>,
  handed: string,
  published: string,
): Promise<boolean | 'unknown'> {
  const row = await readRepoRow(input, target);
  if (row?.defaultBranchHeadSha === published) return true;
  try {
    const check = await ctx.step.run(`index-supersede-check-v1:${published}`, () =>
      compareWithHanded(input, target, handed, published),
    );
    return check.newer;
  } catch (err) {
    if (!(err instanceof ComparisonUnansweredError)) throw err;
    console.warn(
      `[index-handoff] ${target.repoRef}: the git host could not compare a published commit with the handed one`,
      err.cause,
    );
    return 'unknown';
  }
}

/** The host did not say how two commits relate. Never leaves {@link supersedesHanded}. */
class ComparisonUnansweredError extends Error {
  constructor(cause: unknown) {
    super('The git host did not answer the comparison', { cause });
    this.name = 'ComparisonUnansweredError';
  }
}

/** The supersede check's body: `published` holds commits `handed` lacks, and `handed`
 *  holds none `published` lacks. Both halves are needed: after a force-push each side
 *  has commits of its own, and neither is the newer one. */
async function compareWithHanded(
  input: IndexRepoInput,
  target: Extract<IndexTarget, { indexed: true }>,
  handed: string,
  published: string,
): Promise<SupersedeCheckMemo> {
  const compare = async (base: string, head: string): Promise<number | 'unrelated'> => {
    let answer: CommitComparison;
    try {
      answer = await getGitProvider(target.providerId).compareCommits(
        input.installationId,
        input.repoOwner,
        input.repoName,
        base,
        head,
      );
    } catch (err) {
      throw new ComparisonUnansweredError(err);
    }
    if (answer.behindBy !== null) return answer.behindBy;
    if (answer.reason === 'no_common_ancestor') return 'unrelated';
    throw new ComparisonUnansweredError(answer.reason);
  };
  const ahead = await compare(handed, published);
  if (ahead === 'unrelated' || ahead === 0) return { newer: false };
  const behind = await compare(published, handed);
  // GitLab answers an EMPTY list for "nothing the other lacks", which its provider
  // reports as `no_common_ancestor`; with commits listed the other way it means zero.
  return { newer: behind === 0 || behind === 'unrelated' };
}

/** The connected repository row, read fresh. */
function readRepoRow(input: IndexRepoInput, target: Extract<IndexTarget, { indexed: true }>) {
  return withSystemContext((tx) =>
    githubRepoRepository.findConnectedByOrganizationAndName(
      target.organizationId,
      input.repoOwner,
      input.repoName,
      tx,
    ),
  );
}

/** The pending arm: give the run back for another read, no sooner than `minWaitMs`, or
 *  end it when the handoff is overdue. */
function waitOrTimeOut(
  repoRef: string,
  handed: IndexHandoffMemo,
  status: CodeGraphIndexStatus,
  minWaitMs = 0,
): never {
  const now = Date.now();
  if (handoffOverdue(status, handed, now)) {
    throw new IndexHandoffFailedError(
      repoRef,
      handed.commitSha,
      'timed_out',
      overdueDetail(status, handed, now),
    );
  }
  const longWait = now >= Date.parse(handed.handedAt) + INDEX_HANDOFF_DEADLINE_MS;
  const poll = longWait ? INDEX_HANDOFF_QUEUED_POLL_INTERVAL_MS : INDEX_HANDOFF_POLL_INTERVAL_MS;
  return deferRun(
    new Date(now + Math.max(poll, minWaitMs)),
    'index handoff: waiting for motir-codegraph',
  );
}

/** Why an overdue handoff is overdue, in the words of the arm that ended it. */
function overdueDetail(
  status: CodeGraphIndexStatus,
  handed: IndexHandoffMemo,
  now: number,
): string {
  if (now >= Date.parse(handed.handedAt) + INDEX_HANDOFF_MAX_WAIT_MS) {
    const hours = String(INDEX_HANDOFF_MAX_WAIT_MS / 3_600_000);
    return `motir-codegraph did not settle the handed commit within ${hours} hours of the handoff`;
  }
  const minutes = String(INDEX_HANDOFF_DEADLINE_MS / 60_000);
  return status.inProgressJob === null
    ? `motir-codegraph holds no job for the handed commit and did not publish it within ${minutes} minutes of the handoff`
    : `motir-codegraph did not publish the handed commit within ${minutes} minutes of starting it`;
}

/** The resume watch's memo: the resumed commit, handed at the resume. */
function resumeMemo(resume: IndexResumeWatch): IndexHandoffMemo {
  return {
    jobId: RESUME_WATCH_JOB_ID,
    commitSha: resume.commitSha,
    handedAt: resume.resumedAt,
  };
}

/** The memo's job id on a resume watch: the resume queued the service's jobs, and
 *  this run handed none of its own. */
export const RESUME_WATCH_JOB_ID = 'first-index-resume';

/** Read the live head, pick the handoff kind and hand off the head as it is at the
 *  handoff (MOTIR-13769): every run but a resume watch. */
async function handOffAtHead(
  ctx: JobContext,
  input: IndexRepoInput,
  target: Extract<IndexTarget, { indexed: true }>,
  jobId: IndexFleetJobId,
  options: IndexHandoffOptions,
): Promise<IndexHandoffMemo> {
  const head = await ctx.step.run('index-head-v1', () => readHead(input, target));

  const kind = jobId === 'system.code-graph-index' ? 'first_index' : 'refresh';
  const isPush = kind === 'refresh' && options.refreshCause === 'push';
  const fieldsOf = (comparison: PushComparison | null): HandoffKindFields =>
    comparison?.kind === 'push' ? comparison : { kind };

  const comparison = isPush
    ? await ctx.step.run('index-push-diff-v1', () => comparePush(input, target, head.commitSha))
    : null;

  return ctx.step.run('index-handoff-v1', async () => {
    // The memo's comparison ends at the memo's head, so a moved head needs its own.
    // It is asked again if this try is deferred: rare, and never for the memo's pair.
    const now = await readHead(input, target);
    const moved = now.commitSha !== head.commitSha;
    const current = moved && isPush ? await comparePush(input, target, now.commitSha) : comparison;
    return handOff(input, target, fieldsOf(current), now.commitSha);
  });
}

/** The live default-branch head: the head step's body, and the handoff step's first
 *  read. A failure throws, unrecorded, so the idempotent retry policy asks again. */
async function readHead(
  input: IndexRepoInput,
  target: Extract<IndexTarget, { indexed: true }>,
): Promise<{ commitSha: string }> {
  const head = await getGitProvider(target.providerId).resolveRef(
    input.installationId,
    input.repoOwner,
    input.repoName,
    input.defaultBranch,
  );
  if (head.outcome !== 'resolved') {
    throw new Error(
      `index handoff: could not read the head of ${target.repoRef}@${input.defaultBranch} (${head.outcome})`,
    );
  }
  return { commitSha: head.sha };
}

/**
 * The comparison step's body (MOTIR-11884): the head motir-core last STAMPED for
 * the repository, the host's changed paths between it and the head, and the
 * push-or-refresh decision over them.
 *
 * ⚠️ IT NEVER THROWS. A listing that throws despite its contract, or a row read that
 * fails, is a refresh — a whole-tree index is always a correct answer — and the step
 * records it, so a retry does not ask the host again for the same pair. Comparing
 * the STAMPED head with the CURRENT one covers every push since the last published
 * index, however many runs are queued, so no accumulator of push payloads is needed.
 *
 * The comparison uses the installation credential this process holds; nothing
 * credential-shaped is handed to motir-ai. The fallback is logged once, with the
 * repository and the reason only.
 */
async function comparePush(
  input: IndexRepoInput,
  target: Extract<IndexTarget, { indexed: true }>,
  head: string,
): Promise<PushComparison> {
  let stampedHead: string | null = null;
  let listing: ChangedFilesResult | { threw: true } | null = null;
  try {
    const row = await readRepoRow(input, target);
    stampedHead = row?.indexedHeadSha ?? null;
    if (comparable(stampedHead, head)) {
      listing = await getGitProvider(target.providerId).listChangedFiles(
        input.installationId,
        input.repoOwner,
        input.repoName,
        stampedHead,
        head,
      );
    }
  } catch {
    listing = { threw: true };
  }
  const comparison = pushComparisonFor(stampedHead, head, listing);
  if (comparison.kind === 'refresh') {
    console.warn(
      `[index-handoff] ${target.repoRef}: push handed off as a refresh (${comparison.fallback})`,
    );
  }
  return comparison;
}

/**
 * The handoff itself: mint the source URL AT the head and hand off.
 *
 * The URL is the code-graph SOURCE DOOR (`lib/codeGraph/sourceDoor.ts`,
 * MOTIR-12694), not the host's short-lived archive link: the worker downloads
 * when it claims the job, which can be long after this step.
 *
 * ⚠️ THE URL LIVES ONLY IN THIS FUNCTION'S SCOPE, and the step records what it
 * returns — so it returns no URL. A `429 rate_limited` answer defers from inside the
 * step, unrecorded, so the next pass reads the head again, mints a fresh URL and hands off.
 */
async function handOff(
  input: IndexRepoInput,
  target: Extract<IndexTarget, { indexed: true }>,
  kindFields: HandoffKindFields,
  head: string,
): Promise<IndexHandoffMemo> {
  const sourceUrl = await codeGraphHandoffSourceUrl({
    provider: target.providerId,
    installationId: input.installationId,
    owner: input.repoOwner,
    name: input.repoName,
    commit: head,
  });
  const answer = await handOffCodeGraphIndex({
    coreOrganizationId: target.organizationId,
    coreWorkspaceId: input.workspaceId,
    coreProjectId: target.anchorProjectId,
    repoRef: target.repoRef,
    ...kindFields,
    commitSha: head,
    ref: input.defaultBranch,
    sourceUrl,
  });
  if (answer.outcome === 'registration_in_progress') {
    deferRun(
      new Date(Date.now() + INDEX_HANDOFF_REGISTRATION_RETRY_MS),
      'index handoff: the repository is being registered by another request',
    );
  }
  // The code graph refuses only a branch that is not the default one (MOTIR-13712), so
  // this handoff never gets the answer; one that did would be a fault, not an end.
  if (answer.outcome === 'no_open_pull_request') {
    throw new Error('index handoff: the default branch was refused for want of a pull request');
  }
  return { jobId: answer.jobId, commitSha: head, handedAt: new Date().toISOString() };
}

type SettledOutcome =
  | { kind: 'published' }
  /** Another commit published after the handoff. Whether it is a NEWER one is not in
   *  the status: {@link supersedesHanded} decides. */
  | { kind: 'other_published'; publishedCommit: string }
  | { kind: 'failed'; reason: string; message: string }
  | { kind: 'pending' };

/**
 * What the service's status says about THE HANDED COMMIT. Published when it is the
 * indexed commit; still pending while a job for it is queued or running; failed when
 * it is the last failure's commit. A failure of an OLDER commit is
 * history, not this run's outcome.
 *
 * ⚠️ SUPERSEDED (MOTIR-11884). With no debounce, pushes are handed off one run each,
 * and the service's queue supersedes a still-queued push of the same repository and
 * ref by a newer one — so the handed commit may never be published. When nothing is
 * in progress and the service published a DIFFERENT commit after this handoff, the
 * handed job MAY have been superseded or overtaken: this answers `other_published`, and
 * {@link supersedesHanded} settles the run on that commit only when it is a newer one,
 * rather than waiting out the deadline for a commit that will never come. While INDEXING
 * work is in progress, the run keeps waiting.
 *
 * ⚠️ "IN PROGRESS" MEANS A JOB THAT CAN PUBLISH (MOTIR-13074). The service's
 * `inProgressJob` is also a maintenance job — a `release` handing itself back for days,
 * an upload parked on its commit's layer — and a busy repository always has one. Read
 * as "something is in progress", it kept every overtaken run of such a repository
 * pending for ever, so {@link indexingJobOf} decides instead. A maintenance job shown
 * may still hide the handed push queued behind it, so what published last can be the
 * push BEFORE the handed one (MOTIR-13501). That is why another commit is only a
 * candidate here. A run that settled on a newer commit, or ended, while a later one was
 * still to publish is moved on by `system.code-graph-drift-sweep`
 * (`codeGraphDriftService.restampIndexedHeads`).
 *
 * ⚠️ A NEWER COMMIT IS NOT A LATER `publishedAt` (MOTIR-13145). Compaction re-publishes
 * the commit that was ALREADY indexed as a new base layer, with a new `publishedAt`.
 * Settling on it stamped a commit that was not new, ended the run `indexed: true` and
 * left the handed push queued with no run to finish it. The commit indexed when the push
 * was handed off ({@link IndexBaselineMemo}) is never what supersedes it; the run keeps
 * waiting, and settles `published` when its own commit publishes.
 */
export function settledOutcome(
  status: CodeGraphIndexStatus,
  handed: Pick<IndexHandoffMemo, 'commitSha' | 'handedAt'> & {
    /** The commit indexed when the handoff was made: null for none, undefined for unknown. */
    indexedAtHandoff?: string | null;
  },
): SettledOutcome {
  const handedCommit = handed.commitSha;
  if (status.indexedCommit?.commit === handedCommit) return { kind: 'published' };
  if (status.inProgressJob?.commit === handedCommit) return { kind: 'pending' };
  const failure = status.lastFailure;
  // ⚠️ A FAILURE OF THE HANDED COMMIT COUNTS ONLY IF IT CAME AFTER THIS HANDOFF.
  // `lastFailure` is the repository's newest failed job, whenever it failed, and
  // `inProgressJob` is the running job or else the oldest queued one. So when a
  // commit that failed before is handed off again while another job is ahead of
  // it, the old failure is all the status shows — and reading it as this run's
  // would fail the run without ever waiting for the job it just queued.
  if (
    failure?.commit === handedCommit &&
    Date.parse(failure.failedAt) >= Date.parse(handed.handedAt)
  ) {
    // Every failure is a failure: motir-codegraph refuses no repository for its size
    // (MOTIR-12509), so there is no reason here that pauses the repository instead.
    return { kind: 'failed', reason: failure.reason, message: failure.message };
  }
  const published = status.indexedCommit;
  if (
    indexingJobOf(status) === null &&
    published !== null &&
    Date.parse(published.publishedAt) > Date.parse(handed.handedAt) &&
    published.commit !== handed.indexedAtHandoff
  ) {
    return { kind: 'other_published', publishedCommit: published.commit };
  }
  return { kind: 'pending' };
}

/**
 * Whether a pending handoff has run out of time (MOTIR-12929).
 *
 * ⚠️ QUEUED IS NOT LOST. A busy service may take longer than the deadline to START a
 * job, and the job is still indexed when its turn comes, so ending the run then marked
 * a repository failed that was about to be indexed. The three cases:
 *
 *   - the handed commit's job is queued, or another job of the repository is shown: the
 *     service shows ONE job, the running one or else the oldest queued, so the handed
 *     job may wait behind it. Never overdue;
 *   - the handed commit's job is running: overdue a deadline after it started;
 *   - the repository has no job at all: the handed job is gone with nothing published,
 *     overdue a deadline after the handoff.
 *
 * A maintenance job shown (a `release`, an upload; its commit is null) is "another job"
 * here on purpose: the handed job may be queued behind it, invisible.
 *
 * ⚠️ AND EVERY WAIT ENDS AT {@link INDEX_HANDOFF_MAX_WAIT_MS} (MOTIR-13074). The arms
 * above never end a run while the service shows some other job, and a busy repository
 * shows one for days; a handed push superseded in the service's queue never fails, so
 * nothing on the service's side ends it either. Past the bound the handed job can no
 * longer fetch its source, so the run ends `timed_out`, whatever is shown.
 */
export function handoffOverdue(
  status: Pick<CodeGraphIndexStatus, 'inProgressJob'>,
  handed: Pick<IndexHandoffMemo, 'commitSha' | 'handedAt'>,
  now: number,
): boolean {
  if (now >= Date.parse(handed.handedAt) + INDEX_HANDOFF_MAX_WAIT_MS) return true;
  const job = status.inProgressJob;
  if (job !== null && (job.commit !== handed.commitSha || job.state === 'queued')) return false;
  const since = Math.max(
    Date.parse(handed.handedAt),
    Date.parse(job?.startedAt ?? handed.handedAt),
  );
  return now >= since + INDEX_HANDOFF_DEADLINE_MS;
}
