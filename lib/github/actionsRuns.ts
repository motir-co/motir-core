import { listActiveRunIds, type ActiveRunStatus } from '@/lib/github/activeRuns';
import { githubFetch } from '@/lib/github/githubFetch';
import { mintInstallationToken } from '@/lib/github/appAuth';
import { resolveOrgAuth, type GithubOrgTarget } from '@/lib/github/orgTarget';

// The Actions-RUNS boundary (Story MOTIR-6906 · MOTIR-6908) — the one module that
// lists a repository's live workflow runs and cancels them.
//
// It is the sibling of `lib/github/actionsPermissions.ts` and follows its shape:
// all of the host mechanics live here, none of the row bookkeeping does, and the
// line between them is where the tests fake. Services import it directly; routes
// never do (a LEAF PRIMITIVE, in the `appAuth.ts` sense).
//
// It authenticates as the PROVISIONING App's installation (`appAuth.ts`), which
// already holds "Actions" write on the repositories it created — cancelling a run
// adds no App permission. Like the permissions client, it only ever touches
// repositories Motir created, in Motir's own GitHub org, so it is not on the
// `GitProvider` seam.

const GITHUB_API = 'https://api.github.com';

/** Every call here runs inside a background job, and `fetch` has no timeout of
 *  its own (`docs/jobs.md` rule 3). */
const REQUEST_TIMEOUT_MS = 15_000;

/** GitHub's page maximum, for the jobs of one attempt. */
const JOBS_PER_PAGE = 100;

/** What a stop cancels: every status of a run that has not finished, in the order a
 *  run passes through them. A run `pending` behind a concurrency group starts as soon
 *  as the run ahead of it is cancelled, so it comes BEFORE every status that can hold
 *  the group (Bug MOTIR-13385). `waiting` is one of those: a run held for an
 *  environment's approval has its group already. */
const UNFINISHED_RUN_STATUSES = [
  'requested',
  'pending',
  'waiting',
  'queued',
  'in_progress',
] as const satisfies readonly ActiveRunStatus[];

/** Every failure this module raises. No raw GitHub body ever escapes. */
export class ActionsRunsError extends Error {
  readonly code = 'ACTIONS_RUNS_FAILED' as const;
  constructor(
    readonly status: number | null,
    readonly detail: string,
  ) {
    super(
      status === null
        ? `GitHub could not be reached for workflow runs (${detail}).`
        : `GitHub refused a workflow-runs call (HTTP ${status}${detail ? `: ${detail}` : ''}).`,
    );
    this.name = 'ActionsRunsError';
  }
}

export interface ActionsRepoRef {
  /** GitHub's NUMERIC id of the installation the repository lives in — for a
   *  Motir-created repo, the PROVISIONING installation. It is
   *  `GithubInstallation.installationId`, NOT the mirror row's `installationId`,
   *  which is the foreign key to Motir's own cuid (MOTIR-10071). */
  installationId: string;
  owner: string;
  repo: string;
}

/** A repository a job RE-RUN is asked on (MOTIR-11728), and the installation
 *  the job's runner was registered through: `target` as
 *  `fleetRunnerTargetFor(intent)` answers it — `undefined` for the provisioning
 *  org, which `resolveOrgAuth` resolves to `provisioningAuth()`. */
export interface ActionsRerunRef {
  owner: string;
  repo: string;
  target: GithubOrgTarget | undefined;
}

/** A workflow run as a whole-run re-run is decided on (MOTIR-13742). */
export interface WorkflowRunState {
  readonly completed: boolean;
  /** GitHub's conclusion of the latest attempt; null while it runs. */
  readonly conclusion: string | null;
  /** When the latest attempt started; null when GitHub gave none. */
  readonly startedAt: Date | null;
}

/** The statuses `rerunJob` answers as a refusal rather than an error. */
export const RERUN_REFUSAL_STATUSES = [403, 404, 409, 422] as const;
export type RerunRefusalStatus = (typeof RERUN_REFUSAL_STATUSES)[number];

/**
 * GitHub declined to re-run a job (MOTIR-11728). `mayClear` says whether asking
 * again later can succeed:
 *   - `409` — a conflict with the run's current state: may clear.
 *   - `403` — GitHub answers it both for a run still in progress and for an
 *     installation without Actions write; the run's own status tells the two
 *     apart, so it may clear only while the run is unfinished.
 *   - `404` — the job, run or repository is gone: never clears.
 *   - `422` — the request cannot be processed (GitHub's re-run limits): never clears.
 * Carries GitHub's status only — never its body.
 */
export interface JobRerunRefusal {
  readonly refused: true;
  readonly status: RerunRefusalStatus;
  readonly mayClear: boolean;
}

/** The job a Spot-reclaimed runner was working, as {@link actionsRunsClient.resolveRerunJob}
 *  looks it up in the run's latest attempt (MOTIR-12788). */
export interface InterruptedJob {
  runId: string;
  /** The attempt the runner took the job in. */
  runAttempt: number;
  /** The job's id in that attempt. */
  jobId: string;
  /** The job's name — what stays the same across attempts. `null` when the
   *  delivery carried none. */
  jobName: string | null;
  /** The name the interrupted runner registered with. `null` on a row written
   *  before it was recorded. */
  runnerName: string | null;
}

/**
 * Where an interrupted job's re-run stands against the run AS IT IS NOW
 * (MOTIR-12788):
 *   - `rerun` — ask GitHub to re-run `jobId`, the job's id in the run's LATEST
 *     attempt (`runAttempt`). It is the interrupted id itself while no later
 *     attempt exists, and otherwise the later attempt's copy of the job.
 *   - `wait` — the run has not finished: GitHub re-runs nothing in a run that is
 *     still going, so the re-run is asked for once it has.
 *   - `superseded` — a later attempt already ran the job again (a person's
 *     re-run, or another one's): re-running it once more would be a second
 *     re-run of a job that already had one.
 *   - `stale` — the run's commit is no longer the head of its pull request or
 *     branch (MOTIR-12861): a newer commit has its own run, and a re-run here
 *     would take the branch's one `cancel-in-progress` CI slot and cancel it.
 *   - `gone` — the run is gone, or its latest attempt has no job of that name.
 */
export type RerunResolution =
  | { readonly kind: 'rerun'; readonly jobId: string; readonly runAttempt: number }
  | { readonly kind: 'wait' }
  | { readonly kind: 'superseded'; readonly runAttempt: number }
  | { readonly kind: 'stale'; readonly headSha: string }
  | { readonly kind: 'gone' };

/** The pages of one attempt's jobs read at most — 1,000 jobs, past any matrix
 *  GitHub allows (256 jobs per matrix). */
const ATTEMPT_JOB_PAGES = 10;

/** The conclusions a job carried into a later attempt keeps when the reclaim
 *  cut it off — the ones a re-run still owes. `null` is a job never concluded. */
const CUT_OFF_CONCLUSIONS: ReadonlySet<string | null> = new Set(['failure', 'cancelled', null]);

interface AttemptJob {
  id: number;
  name: string;
  runner_name: string | null;
  conclusion: string | null;
}

export const actionsRunsClient = {
  /**
   * The ids of every run on one repository that has not finished, each once and in
   * the order to CANCEL them: a run held behind another before the run that holds
   * it back ({@link UNFINISHED_RUN_STATUSES}). Read by
   * {@link listActiveRunIds}, which does not trust GitHub's `status` filter alone: a
   * run the filter left out was not cancelled, and asked the fleet for a runner
   * again after the stop (Bug MOTIR-13380).
   *
   * A `404` answers an empty list: the repository is gone (deleted, or handed off
   * out of Motir's org), so nothing on it is Motir's to cancel.
   */
  async listActiveRuns(ref: ActionsRepoRef, now: Date = new Date()): Promise<number[]> {
    const token = await mintToken(ref.installationId);
    const readPage = async (query: string): Promise<unknown> => {
      const res = await call(`${repoUrl(ref)}/actions/runs?${query}`, 'GET', token);
      if (res.status === 404) return null;
      if (res.status !== 200) throw new ActionsRunsError(res.status, await errorDetail(res));
      return readJson(res);
    };
    return (await listActiveRunIds(readPage, now, UNFINISHED_RUN_STATUSES)) ?? [];
  },

  /**
   * Cancel one run. Answers `true` when GitHub accepted the cancel (`202`), and
   * `false` when there was nothing left to cancel: `409` (the run finished in the
   * meantime) or `404` (the run or its repository is gone). Both of those are the
   * outcome a stop wants, so neither is an error.
   */
  async cancelRun(ref: ActionsRepoRef, runId: number): Promise<boolean> {
    const token = await mintToken(ref.installationId);
    const res = await call(`${repoUrl(ref)}/actions/runs/${runId}/cancel`, 'POST', token);
    if (res.status === 202) return true;
    if (res.status === 409 || res.status === 404) return false;
    throw new ActionsRunsError(res.status, await errorDetail(res));
  },

  /**
   * Re-run ONE job of a workflow run (MOTIR-11728) — the job a Spot-reclaimed
   * runner was working — through the installation its runner was registered
   * through. `POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun`; GitHub
   * documents `201` and `403` (REST docs, Workflow runs › Re-run a job from a
   * workflow run). Answers `true` on `201`, a {@link JobRerunRefusal} on
   * 403/404/409/422, and throws {@link ActionsRunsError} on anything else or when
   * GitHub cannot be reached. A `403` also reads the run's status (`runId`), so
   * a run that has not finished yet reads as a refusal that may clear.
   */
  async rerunJob(
    ref: ActionsRerunRef,
    jobId: string,
    runId: string,
  ): Promise<true | JobRerunRefusal> {
    const token = await rerunToken(ref.target);
    const res = await call(
      `${repoUrl(ref)}/actions/jobs/${encodeURIComponent(jobId)}/rerun`,
      'POST',
      token,
    );
    return rerunAnswer(res, ref, runId, token);
  },

  /**
   * Re-run EVERY failed job of a workflow run, and the jobs that depend on them,
   * in ONE new attempt (MOTIR-12887).
   * `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs`; GitHub
   * documents `201` (REST docs, Workflow runs › Re-run failed jobs from a workflow
   * run), under the same Actions write as {@link rerunJob}. It is the only call
   * that re-runs more than one job at once: a job re-run starts an attempt of its
   * own, and GitHub refuses the next until that one has ended. Answers and throws
   * exactly as {@link rerunJob} does. A repository Motir created may be named by
   * its installation instead, as {@link cancelRun} takes it.
   */
  async rerunFailedJobs(
    ref: ActionsRerunRef | ActionsRepoRef,
    runId: string,
  ): Promise<true | JobRerunRefusal> {
    const token =
      'installationId' in ref ? await mintToken(ref.installationId) : await rerunToken(ref.target);
    const res = await call(
      `${repoUrl(ref)}/actions/runs/${encodeURIComponent(runId)}/rerun-failed-jobs`,
      'POST',
      token,
    );
    return rerunAnswer(res, ref, runId, token);
  },

  /**
   * One run as it is NOW, or `null` when GitHub no longer has it (MOTIR-13742).
   * Throws {@link ActionsRunsError} on any other answer.
   */
  async readRunState(ref: ActionsRepoRef, runId: string): Promise<WorkflowRunState | null> {
    const run = await readRun(ref, runId, await mintToken(ref.installationId));
    if (!run) return null;
    return {
      completed: run.status === 'completed',
      conclusion: run.conclusion ?? null,
      startedAt: run.startedAt ? new Date(run.startedAt) : null,
    };
  },

  /**
   * The ids of the jobs of one attempt GitHub concluded `failure` — the ones
   * {@link rerunFailedJobs} is documented to re-run (MOTIR-12887). A `cancelled`
   * job is not among them: the documentation says only "failed". Throws
   * {@link ActionsRunsError} when the jobs cannot be read.
   */
  async listFailedJobIds(
    ref: ActionsRerunRef,
    runId: string,
    runAttempt: number,
  ): Promise<ReadonlySet<string>> {
    const token = await rerunToken(ref.target);
    const jobs = await readAttemptJobs(ref, runId, runAttempt, token);
    return new Set(jobs.filter((j) => j.conclusion === 'failure').map((j) => String(j.id)));
  },

  /**
   * Find what to re-run for a job a Spot reclaim cut off, in the run as it is
   * NOW (MOTIR-12788) — see {@link RerunResolution}.
   *
   * A job re-run on GitHub starts a NEW attempt of the whole run, with new job
   * ids, and GitHub re-runs nothing while a run is going. So when a reclaim cuts
   * off two jobs of one run, the first re-run starts attempt N+1 and the second
   * is refused while it runs; by the time that attempt ends the second job's id
   * belongs to an attempt that is no longer the latest. The job is therefore
   * looked up BY NAME in the latest attempt: the copy GitHub carried over from
   * the interrupted attempt still names the interrupted runner and is the one to
   * re-run; a job of that name that ran on another runner has been re-run
   * already. Without a runner name, a copy is told by its conclusion. A job with
   * no name cannot be found in a later attempt and is asked for by its own id.
   *
   * A run of a commit that is no longer the head of its pull request or branch
   * is `stale` and is never re-run (MOTIR-12861): the workflow's concurrency
   * group is per ref with `cancel-in-progress`, so the re-run would cancel the
   * run of the head.
   *
   * Throws {@link ActionsRunsError} when GitHub cannot be reached or answers
   * anything but 200 / 404 — a read that may clear.
   */
  async resolveRerunJob(ref: ActionsRerunRef, job: InterruptedJob): Promise<RerunResolution> {
    const token = await rerunToken(ref.target);
    const run = await readRun(ref, job.runId, token);
    if (run === null) return { kind: 'gone' };
    if (run.status !== 'completed') return { kind: 'wait' };
    if (await isStaleHead(ref, run, token)) return { kind: 'stale', headSha: run.headSha! };
    if (run.runAttempt <= job.runAttempt || job.jobName === null) {
      return { kind: 'rerun', jobId: job.jobId, runAttempt: job.runAttempt };
    }
    const named = (await readAttemptJobs(ref, job.runId, run.runAttempt, token)).filter(
      (candidate) => candidate.name === job.jobName,
    );
    if (named.length === 0) return { kind: 'gone' };
    const carried = named.find((candidate) => isCarriedCopy(candidate, job.runnerName));
    if (!carried) return { kind: 'superseded', runAttempt: run.runAttempt };
    return { kind: 'rerun', jobId: String(carried.id), runAttempt: run.runAttempt };
  },
};

/** What GitHub answered a re-run call: `true` on `201`, a refusal on 403 / 404 /
 *  409 / 422 — a `403` also reads whether the run has finished — and the typed
 *  error on anything else. */
async function rerunAnswer(
  res: Response,
  ref: Pick<ActionsRerunRef, 'owner' | 'repo'>,
  runId: string,
  token: string,
): Promise<true | JobRerunRefusal> {
  if (res.status === 201) return true;
  if (res.status === 409) return { refused: true, status: 409, mayClear: true };
  if (res.status === 404 || res.status === 422) {
    return { refused: true, status: res.status, mayClear: false };
  }
  if (res.status === 403) {
    return { refused: true, status: 403, mayClear: await runUnfinished(ref, runId, token) };
  }
  throw new ActionsRunsError(res.status, await errorDetail(res));
}

/** Whether `candidate`, a job of a later attempt, is the copy GitHub carried
 *  over of the interrupted job rather than a job that ran again: it names the
 *  interrupted runner, or — with no runner name to compare — it still holds a
 *  cut-off conclusion. */
function isCarriedCopy(candidate: AttemptJob, runnerName: string | null): boolean {
  if (!CUT_OFF_CONCLUSIONS.has(candidate.conclusion)) return false;
  return runnerName === null || candidate.runner_name === runnerName;
}

interface RunRead {
  status: string;
  runAttempt: number;
  /** The commit the run was started for; `undefined` when the body carried none. */
  headSha: string | undefined;
  headBranch: string | undefined;
  event: string | undefined;
  conclusion: string | undefined;
  /** When the latest attempt started. */
  startedAt: string | undefined;
  /** The pull requests GitHub associates with the run. */
  pullRequests: number[];
}

/** One run's status, latest attempt and commit, or `null` when GitHub no longer has it. */
async function readRun(
  ref: Pick<ActionsRerunRef, 'owner' | 'repo'>,
  runId: string,
  token: string,
): Promise<RunRead | null> {
  const res = await call(`${repoUrl(ref)}/actions/runs/${encodeURIComponent(runId)}`, 'GET', token);
  if (res.status === 404) return null;
  if (res.status !== 200) throw new ActionsRunsError(res.status, await errorDetail(res));
  const body = await readJson(res);
  const status = body['status'];
  const runAttempt = body['run_attempt'];
  if (typeof status !== 'string' || typeof runAttempt !== 'number') {
    throw new ActionsRunsError(res.status, 'the run carried no status or attempt');
  }
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
  const prs = Array.isArray(body['pull_requests']) ? body['pull_requests'] : [];
  return {
    status,
    runAttempt,
    headSha: str(body['head_sha']),
    headBranch: str(body['head_branch']),
    event: str(body['event']),
    conclusion: str(body['conclusion']),
    startedAt: str(body['run_started_at']),
    pullRequests: prs.flatMap((pr: unknown) => {
      const n = (pr as { number?: unknown } | null)?.number;
      return typeof n === 'number' ? [n] : [];
    }),
  };
}

/**
 * Whether the run's commit is no longer the head it was started for (MOTIR-12861).
 * A run with pull requests is stale when none of them still has its `head_sha`
 * as head; a `push` run, when its branch has moved on; a `merge_group` run, when
 * its queue branch is gone or has moved to another commit (MOTIR-13234). Anything
 * that cannot be told (no commit in the body, a `push` branch GitHub has no ref
 * for — a tag — or a pull request that is gone) is NOT stale: the re-run then
 * goes ahead as before.
 */
async function isStaleHead(
  ref: Pick<ActionsRerunRef, 'owner' | 'repo'>,
  run: RunRead,
  token: string,
): Promise<boolean> {
  if (!run.headSha) return false;
  if (run.pullRequests.length > 0) {
    let read = 0;
    for (const number of run.pullRequests) {
      const res = await call(`${repoUrl(ref)}/pulls/${number}`, 'GET', token);
      if (res.status === 404) continue;
      if (res.status !== 200) throw new ActionsRunsError(res.status, await errorDetail(res));
      read += 1;
      const head = ((await readJson(res))['head'] as { sha?: unknown } | null)?.sha;
      if (head === run.headSha) return false;
    }
    return read > 0;
  }
  const queueRun = run.event === 'merge_group';
  if ((run.event !== 'push' && !queueRun) || !run.headBranch) return false;
  const path = run.headBranch.split('/').map(encodeURIComponent).join('/');
  const res = await call(`${repoUrl(ref)}/git/ref/heads/${path}`, 'GET', token);
  // A merge queue run builds a temporary branch GitHub deletes when its entry
  // leaves the queue or is rebuilt on a new base, so a missing ref means the run
  // can no longer merge anything (MOTIR-13234). For a push run a missing ref is
  // a tag and cannot be told.
  if (res.status === 404) return queueRun;
  if (res.status !== 200) throw new ActionsRunsError(res.status, await errorDetail(res));
  const sha = ((await readJson(res))['object'] as { sha?: unknown } | null)?.sha;
  return typeof sha === 'string' && sha !== run.headSha;
}

/** Every job of one attempt, page by page up to {@link ATTEMPT_JOB_PAGES}. */
async function readAttemptJobs(
  ref: Pick<ActionsRerunRef, 'owner' | 'repo'>,
  runId: string,
  attempt: number,
  token: string,
): Promise<AttemptJob[]> {
  const jobs: AttemptJob[] = [];
  for (let page = 1; page <= ATTEMPT_JOB_PAGES; page += 1) {
    const res = await call(
      `${repoUrl(ref)}/actions/runs/${encodeURIComponent(runId)}/attempts/${attempt}/jobs` +
        `?per_page=${JOBS_PER_PAGE}&page=${page}`,
      'GET',
      token,
    );
    if (res.status !== 200) throw new ActionsRunsError(res.status, await errorDetail(res));
    const listed = (await readJson(res))['jobs'];
    const pageJobs = Array.isArray(listed) ? listed.filter(isAttemptJob) : [];
    jobs.push(...pageJobs);
    if (!Array.isArray(listed) || listed.length < JOBS_PER_PAGE) break;
  }
  return jobs;
}

function isAttemptJob(value: unknown): value is AttemptJob {
  if (typeof value !== 'object' || value === null) return false;
  const job = value as Record<string, unknown>;
  return (
    typeof job['id'] === 'number' &&
    typeof job['name'] === 'string' &&
    (job['runner_name'] === null || typeof job['runner_name'] === 'string') &&
    (job['conclusion'] === null || typeof job['conclusion'] === 'string')
  );
}

/** A 200 body as an object; anything unreadable is the typed error. */
async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    if (typeof body === 'object' && body !== null) return body as Record<string, unknown>;
  } catch {
    // falls through to the typed error below
  }
  throw new ActionsRunsError(res.status, 'the body was not a JSON object');
}

/** Whether a run has NOT finished (any status but `completed`). A run that
 *  cannot be read answers `false`: a 403 is then taken at its word. */
async function runUnfinished(
  ref: Pick<ActionsRerunRef, 'owner' | 'repo'>,
  runId: string,
  token: string,
): Promise<boolean> {
  let res: Response;
  try {
    res = await call(`${repoUrl(ref)}/actions/runs/${encodeURIComponent(runId)}`, 'GET', token);
  } catch {
    return false;
  }
  if (res.status !== 200) return false;
  try {
    const body = (await res.json()) as { status?: unknown };
    return typeof body.status === 'string' && body.status !== 'completed';
  } catch {
    return false;
  }
}

/** A token for the runner's installation. A failed mint is an `ActionsRunsError`
 *  with no status: it may clear, and never carries a token. */
async function rerunToken(target: GithubOrgTarget | undefined): Promise<string> {
  try {
    return (await resolveOrgAuth(target)).token;
  } catch (err) {
    throw new ActionsRunsError(null, err instanceof Error ? err.message : 'unknown');
  }
}

function repoUrl(ref: Pick<ActionsRepoRef, 'owner' | 'repo'>): string {
  return `${GITHUB_API}/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
}

async function call(url: string, method: 'GET' | 'POST', token: string): Promise<Response> {
  try {
    return await githubFetch('actionsRuns', url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'motir',
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ActionsRunsError(null, err instanceof Error ? err.message : 'unknown');
  }
}

async function mintToken(installationId: string): Promise<string> {
  try {
    const { token } = await mintInstallationToken(installationId, 'provisioning');
    return token;
  } catch (err) {
    throw new ActionsRunsError(null, err instanceof Error ? err.message : 'unknown');
  }
}

/** GitHub's `message`, trimmed to a short developer detail — never the payload. */
async function errorDetail(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json();
    const message =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>)['message']
        : null;
    return typeof message === 'string' ? message.slice(0, 200) : '';
  } catch {
    return '';
  }
}
