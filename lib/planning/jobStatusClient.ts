export type JobStatusRead = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

const JOB_STATUSES: ReadonlySet<unknown> = new Set<JobStatusRead>([
  'queued',
  'running',
  'succeeded',
  'failed',
  'canceled',
]);

/** Answers a retry cannot change: not signed in, not allowed, no such job. */
const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

/**
 * A Motir job's own status (MOTIR-12980), read through `GET /api/ai/jobs/[jobId]` — the
 * record to ask when a job's STREAM broke, because a connection says nothing about a run.
 *
 * `'refused'` when the server will not answer for this job at all, and `null` when the
 * status cannot be read right now.
 */
export async function readJobStatus(
  jobId: string,
  signal?: AbortSignal,
): Promise<JobStatusRead | 'refused' | null> {
  try {
    const res = await fetch(`/api/ai/jobs/${encodeURIComponent(jobId)}`, {
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    });
    if (REFUSED_STATUSES.has(res.status)) return 'refused';
    if (!res.ok) return null;
    const { status } = (await res.json()) as { status?: unknown };
    return JOB_STATUSES.has(status) ? (status as JobStatusRead) : null;
  } catch {
    return null;
  }
}

/**
 * Whether a Motir job has ENDED (MOTIR-10453).
 *
 * `true` when the job is terminal, `false` while it is `queued` or `running`, and `null`
 * when the status cannot be read. A caller that must not act on a finished job treats
 * `null` as "do not know" and decides for itself.
 */
export async function isJobOver(jobId: string, signal?: AbortSignal): Promise<boolean | null> {
  const status = await readJobStatus(jobId, signal);
  if (status === null || status === 'refused') return null;
  return status !== 'queued' && status !== 'running';
}
