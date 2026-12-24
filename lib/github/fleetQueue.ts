import { githubFetch } from '@/lib/github/githubFetch';
import { isMotirFleetJob } from '@/lib/ciFleet/config';
import { resolveOrgAuth, type GithubOrgTarget } from '@/lib/github/orgTarget';

// WHAT GITHUB HOLDS QUEUED FOR THE FLEET (Bug MOTIR-8976) — the read side of the
// reconcile sweep. The fleet's own intents are a record of what it was TOLD, and a
// fleet runner is not tied to a job (GitHub gives a new runner to the OLDEST queued
// job carrying the label), so the only record that survives a lost runner is
// GitHub's own queue. This module reads that queue and the org's live runners,
// authenticated through the same `resolveOrgAuth(target)` the boot and settle
// paths use: no target is the provisioning org, a target is a connected org.

const GITHUB_API = 'https://api.github.com';

/** Every call runs inside a background job, and `fetch` has no timeout of its own. */
const REQUEST_TIMEOUT_MS = 15_000;

/** GitHub's page maximum. A repo with more live runs than this is finished by the
 *  next tick, which sees what is left. */
const PER_PAGE = 100;

/** The statuses of a run that can hold a queued job: every status but `completed`,
 *  in the order a run passes through them, so a run that moves on between two reads
 *  is in the later one. `pending` is one of them (Bug MOTIR-13406): GitHub can keep
 *  a run `pending` for as long as its job waits, after the run's concurrency group
 *  has released it and the job is `queued`. The run's status only says which runs
 *  to look into; the job's own status decides what is counted. */
const ACTIVE_RUN_STATUSES = ['requested', 'waiting', 'pending', 'queued', 'in_progress'] as const;

/** How far back the unfiltered runs list is read (MOTIR-13374): GitHub cancels a
 *  self-hosted job that has been queued for 24 hours. */
export const RECENT_RUNS_WINDOW_MS = 24 * 60 * 60_000;

/** Pages of the unfiltered runs list read per repository. A bound on one tick's
 *  calls, above the busiest repository's day of runs; the window ends the walk
 *  first everywhere else. */
export const MAX_RECENT_RUN_PAGES = 10;

/** Pages of the org runner list read per org — the fleet's pool is bounded well
 *  below this. */
const MAX_RUNNER_PAGES = 5;

export class FleetQueueApiError extends Error {
  readonly code = 'FLEET_QUEUE_API_FAILED' as const;
  constructor(
    readonly status: number | null,
    detail: string,
  ) {
    super(
      status === null
        ? `GitHub could not be reached for the fleet queue (${detail}).`
        : `GitHub refused a fleet-queue call (HTTP ${status}${detail ? `: ${detail}` : ''}).`,
    );
    this.name = 'FleetQueueApiError';
  }
}

/** One job GitHub holds queued for the fleet label. */
export interface QueuedFleetJob {
  runId: string;
  runAttempt: number;
  jobId: string;
  jobName: string | null;
  workflowName: string | null;
  repoOwner: string;
  repoName: string;
  labels: string[];
  /** When GitHub created the job — the age the reconcile grace is measured from. */
  createdAt: Date;
}

/** A runner registered in the org, as far as coverage needs to know. */
export interface OrgRunner {
  id: number;
  name: string;
  online: boolean;
  busy: boolean;
  labels: string[];
}

export interface FleetQueueRepoRef {
  owner: string;
  repo: string;
}

/** A run whose jobs GitHub would not list — left out of this read (MOTIR-10790). */
export interface SkippedFleetRun {
  repoOwner: string;
  repoName: string;
  runId: string;
  /** GitHub's HTTP status, or `null` when GitHub could not be reached at all. */
  status: number | null;
  detail: string;
}

/** One repository's queued fleet jobs, and the runs that could not be read. */
export interface QueuedFleetJobsRead {
  jobs: QueuedFleetJob[];
  skippedRuns: SkippedFleetRun[];
  /** Set when GitHub answered the runs list `404`: the repository is gone, or the
   *  credential the read used cannot see it — the fleet App is not installed on
   *  it (MOTIR-11437). Either way nothing about its queue is known. */
  unreadable?: true;
}

export const fleetQueueClient = {
  /**
   * Every job of one repository that is `queued` AND asks for the fleet label.
   * A run that is `in_progress` can still hold queued jobs (PR #785's `CI complete`
   * sat behind finished siblings), and so can one that reads `pending` (Bug
   * MOTIR-13406), so every run that has not finished is read — by
   * {@link listActiveRunIds}, which does not trust GitHub's `status` filter alone
   * (Bug MOTIR-13374). A `404` answers an empty list marked `unreadable`: the repository is gone, or the
   * credential cannot see it because the fleet App is not installed on it
   * (MOTIR-11437).
   *
   * ⚠️ ONE UNREADABLE RUN IS SKIPPED, NOT FATAL (Bug MOTIR-10790). GitHub can
   * answer one run's jobs read with a 5xx for hours while every other run reads
   * fine (motir-meta run 42516284826 answered 502 on every read). Throwing there
   * aborted the whole org's reconcile, so every stranded job in the org waited
   * with it. A failed jobs read now skips that run and names it in `skippedRuns`;
   * the runs-list reads stay fatal, because without them nothing about the
   * repository is known and the caller must report it as a failure.
   */
  async listQueuedFleetJobs(
    ref: FleetQueueRepoRef,
    target?: GithubOrgTarget,
    now: Date = new Date(),
  ): Promise<QueuedFleetJobsRead> {
    const { token } = await resolveOrgAuth(target);
    const repoUrl = `${GITHUB_API}/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
    const runIds = await listActiveRunIds(repoUrl, token, now);
    if (runIds === null) return { jobs: [], skippedRuns: [], unreadable: true };

    const jobs: QueuedFleetJob[] = [];
    const skippedRuns: SkippedFleetRun[] = [];
    const skip = (runId: number, status: number | null, detail: string) =>
      skippedRuns.push({
        repoOwner: ref.owner,
        repoName: ref.repo,
        runId: String(runId),
        status,
        detail,
      });
    for (const runId of runIds) {
      let res: Response;
      try {
        res = await call(
          `${repoUrl}/actions/runs/${runId}/jobs?filter=latest&per_page=${PER_PAGE}`,
          token,
        );
      } catch (err) {
        // `call` throws only a typed unreachable error (a timeout on this run).
        const failure = err as FleetQueueApiError;
        skip(runId, failure.status, failure.message);
        continue;
      }
      if (res.status === 404) continue;
      if (!res.ok) {
        skip(runId, res.status, await errorDetail(res));
        continue;
      }
      const body = asRecord(await res.json());
      for (const entry of asArray(body?.['jobs'])) {
        const job = asRecord(entry);
        if (!job || job['status'] !== 'queued') continue;
        const labels = asArray(job['labels']).filter((l): l is string => typeof l === 'string');
        if (!isMotirFleetJob(labels)) continue;
        const id = job['id'];
        const createdAt = new Date(String(job['created_at'] ?? ''));
        if (typeof id !== 'number' || Number.isNaN(createdAt.getTime())) continue;
        jobs.push({
          runId: String(runId),
          runAttempt: typeof job['run_attempt'] === 'number' ? job['run_attempt'] : 1,
          jobId: String(id),
          jobName: typeof job['name'] === 'string' ? job['name'] : null,
          workflowName: typeof job['workflow_name'] === 'string' ? job['workflow_name'] : null,
          repoOwner: ref.owner,
          repoName: ref.repo,
          labels,
          createdAt,
        });
      }
    }
    return { jobs, skippedRuns };
  },

  /** Every runner registered in the target's org that carries a fleet label — the
   *  x86 one or the arm64 one (MOTIR-11781), each listed with its labels. */
  async listFleetRunners(target?: GithubOrgTarget): Promise<OrgRunner[]> {
    const { org, token } = await resolveOrgAuth(target);
    const runners: OrgRunner[] = [];
    for (let page = 1; page <= MAX_RUNNER_PAGES; page++) {
      const res = await call(
        `${GITHUB_API}/orgs/${encodeURIComponent(org)}/actions/runners?per_page=${PER_PAGE}&page=${page}`,
        token,
      );
      if (!res.ok) throw new FleetQueueApiError(res.status, await errorDetail(res));
      const body = asRecord(await res.json());
      const listed = asArray(body?.['runners']);
      for (const entry of listed) {
        const runner = asRecord(entry);
        if (!runner || typeof runner['id'] !== 'number') continue;
        const labels = asArray(runner['labels'])
          .map((l) => asRecord(l)?.['name'])
          .filter((n): n is string => typeof n === 'string');
        if (!isMotirFleetJob(labels)) continue;
        runners.push({
          id: runner['id'],
          name: String(runner['name'] ?? ''),
          online: runner['status'] === 'online',
          busy: runner['busy'] === true,
          labels,
        });
      }
      if (listed.length < PER_PAGE) break;
    }
    return runners;
  },
};

/**
 * The ids of every run of one repository that has not finished, or `null` when
 * GitHub answers `404`.
 *
 * ⚠️ THE `status` FILTER IS NOT A COMPLETE LIST (Bug MOTIR-13374). GitHub answers
 * `?status=` from an index that can lag behind the run itself: a production deploy
 * that had waited on a concurrency group read `queued` on its own page and in the
 * unfiltered list while `?status=queued` answered `total_count: 0` for 39 minutes,
 * so its job was never counted and never got a runner. Asking the filter for more
 * statuses does not close that gap: a run the index holds under a stale status is
 * dropped from that status's rows too. So the recent runs are also read UNFILTERED
 * and their own `status` decides. The filtered reads stay, because they alone reach
 * an active run older than the window.
 */
async function listActiveRunIds(
  repoUrl: string,
  token: string,
  now: Date,
): Promise<Set<number> | null> {
  const ids = new Set<number>();
  for (const status of ACTIVE_RUN_STATUSES) {
    const runs = await listRuns(`${repoUrl}/actions/runs?status=${status}`, token);
    if (runs === null) return null;
    for (const run of runs) if (typeof run['id'] === 'number') ids.add(run['id']);
  }

  // Newest first. A run created while the pages are read pushes the others down,
  // so a page can repeat a run and never skips one.
  const since = now.getTime() - RECENT_RUNS_WINDOW_MS;
  for (let page = 1; page <= MAX_RECENT_RUN_PAGES; page++) {
    const runs = await listRuns(`${repoUrl}/actions/runs?page=${page}`, token);
    if (runs === null) return null;
    for (const run of runs) {
      if (typeof run['id'] === 'number' && isActiveRunStatus(run['status'])) ids.add(run['id']);
    }
    const oldest = new Date(String(runs.at(-1)?.['created_at'] ?? '')).getTime();
    if (runs.length < PER_PAGE || oldest < since) break;
  }
  return ids;
}

function isActiveRunStatus(status: unknown): boolean {
  return ACTIVE_RUN_STATUSES.some((active) => active === status);
}

/** One page of a runs list, or `null` for a `404`; any other refusal throws. */
async function listRuns(url: string, token: string): Promise<Record<string, unknown>[] | null> {
  const res = await call(`${url}&per_page=${PER_PAGE}`, token);
  if (res.status === 404) return null;
  if (!res.ok) throw new FleetQueueApiError(res.status, await errorDetail(res));
  return asArray(asRecord(await res.json())?.['workflow_runs'])
    .map(asRecord)
    .filter((run) => run !== null);
}

async function call(url: string, token: string): Promise<Response> {
  try {
    return await githubFetch('fleetQueue', url, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'motir',
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new FleetQueueApiError(null, err instanceof Error ? err.message : 'unknown');
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** GitHub's `message`, trimmed — never the payload. */
async function errorDetail(res: Response): Promise<string> {
  try {
    const message = asRecord(await res.json())?.['message'];
    return typeof message === 'string' ? message.slice(0, 200) : '';
  } catch {
    return '';
  }
}
