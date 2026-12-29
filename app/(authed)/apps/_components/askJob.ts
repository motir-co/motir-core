import { STALL_MS } from '@/lib/hooks/useGeneratingPlanPoll';

/**
 * Ask a running job for something: true when the server took the request, false when it
 * refused it or never answered. True is never the job's state. The page learns that from the
 * reading it polls.
 */
export async function askJob(
  jobId: string,
  door: 'stop' | 'check-in',
  body?: Record<string, string>,
): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), STALL_MS);
  try {
    const res = await fetch(`/api/generation-jobs/${encodeURIComponent(jobId)}/${door}`, {
      method: 'POST',
      cache: 'no-store',
      signal: ctrl.signal,
      ...(body
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
