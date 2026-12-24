// WHICH RUNS OF A REPOSITORY ARE STILL GOING (Bugs MOTIR-13374 · MOTIR-13380) — the
// one walk over GitHub's runs list that the reconcile sweep (`fleetQueue.ts`) and
// the fleet stop (`actionsRuns.ts`) both answer from. Each brings its own token,
// timeout and typed error in the `readPage` it passes, and says which statuses it
// counts as active (MOTIR-13385); this module owns which pages are asked for.

/** Every status of a run that has not finished — all of GitHub's but `completed`. */
export type ActiveRunStatus = 'requested' | 'waiting' | 'pending' | 'queued' | 'in_progress';

/** GitHub's page maximum. A repository with more runs than this under one status is
 *  finished by the caller's next pass, which sees what is left. */
const PER_PAGE = 100;

/** How far back the unfiltered runs list is read (MOTIR-13374): GitHub cancels a
 *  self-hosted job that has been queued for 24 hours. */
export const RECENT_RUNS_WINDOW_MS = 24 * 60 * 60_000;

/** Pages of the unfiltered runs list read per repository. A bound on one pass's
 *  calls, above the busiest repository's day of runs; the window ends the walk
 *  first everywhere else. */
export const MAX_RECENT_RUN_PAGES = 10;

/**
 * Reads one page of a repository's runs list: `query` is the query string of
 * `GET /repos/{owner}/{repo}/actions/runs`. Answers GitHub's body, or `null` when
 * GitHub answers `404`; any other refusal throws the caller's own typed error.
 */
export type ReadRunsPage = (query: string) => Promise<unknown>;

/**
 * The ids of every run of one repository in one of `statuses`, each once, or `null`
 * when GitHub answers `404`.
 *
 * The ids come GROUPED IN THE ORDER OF `statuses`, whichever read found the run, so
 * a caller that acts on them one by one can put one status before another. Name the
 * statuses in the order a run passes through them: each is asked for in turn, and a
 * run that moves on between two reads is then in the later one.
 *
 * ⚠️ THE `status` FILTER IS NOT A COMPLETE LIST (Bug MOTIR-13374). GitHub answers
 * `?status=` from an index that can lag behind the run itself: a production deploy
 * that had waited on a concurrency group read `queued` on its own page and in the
 * unfiltered list while `?status=queued` answered `total_count: 0` for 39 minutes,
 * so its job was never counted and never got a runner. Asking for more statuses
 * does not help: a run the index holds under a stale status is dropped from that
 * status's rows too. So the recent runs are also read UNFILTERED and their own
 * `status` decides. The filtered reads stay, because they alone reach an active
 * run older than the window.
 */
export async function listActiveRunIds(
  readPage: ReadRunsPage,
  now: Date,
  statuses: readonly ActiveRunStatus[],
): Promise<number[] | null> {
  const statusOf = new Map<number, ActiveRunStatus>();
  for (const status of statuses) {
    const runs = await listRuns(readPage, `status=${status}`);
    if (runs === null) return null;
    for (const run of runs) if (typeof run['id'] === 'number') statusOf.set(run['id'], status);
  }

  // Newest first. A run created while the pages are read pushes the others down,
  // so a page can repeat a run and never skips one.
  const since = now.getTime() - RECENT_RUNS_WINDOW_MS;
  for (let page = 1; page <= MAX_RECENT_RUN_PAGES; page++) {
    const runs = await listRuns(readPage, `page=${page}`);
    if (runs === null) return null;
    for (const run of runs) {
      const status = statuses.find((active) => active === run['status']);
      if (typeof run['id'] === 'number' && status) statusOf.set(run['id'], status);
    }
    const oldest = new Date(String(runs.at(-1)?.['created_at'] ?? '')).getTime();
    if (runs.length < PER_PAGE || oldest < since) break;
  }
  return statuses.flatMap((status) =>
    [...statusOf].filter(([, runStatus]) => runStatus === status).map(([id]) => id),
  );
}

/** The rows of one page of the runs list, or `null` for a `404`. */
async function listRuns(
  readPage: ReadRunsPage,
  query: string,
): Promise<Record<string, unknown>[] | null> {
  const body = await readPage(`${query}&per_page=${PER_PAGE}`);
  if (body === null) return null;
  const rows = asRecord(body)?.['workflow_runs'];
  return (Array.isArray(rows) ? rows : []).map(asRecord).filter((run) => run !== null);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}
