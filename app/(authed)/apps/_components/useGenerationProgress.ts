'use client';

import { useEffect, useRef, useState } from 'react';
import type { BuildProgressState, GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { STALL_MS } from '@/lib/hooks/useGeneratingPlanPoll';
import { POLL_MS } from '@/lib/live/sources/planPollSource';
import { useServerRetry } from './useServerRetry';

// THE BUILD PAGE'S POLL (Story MOTIR-8364 · MOTIR-13277), keyed on a generation job. The
// READ POLICY is `useGeneratingPlanPoll`'s: no read behind one in flight, a read still out
// after STALL_MS abandoned, an answer older than the last applied dropped, the last
// snapshot kept through a failed tick, everything aborted on unmount and on a new job. Its
// TRANSPORT is not: the live-signal seam is keyed on a plan and a job is not one, so this
// is a plain interval on the same cadence.

const TERMINAL: readonly BuildProgressState[] = [
  'succeeded',
  'failed',
  'stopped_for_no_credit',
  'stopped',
];

/** The job has ended: nothing it reports can change. `stalled` is not an end. */
export function isTerminalProgress(state: BuildProgressState): boolean {
  return TERMINAL.includes(state);
}

/** One read of a job's reading: a first build's, or a change's, as the route answers it. */
export async function fetchJobReading<T>(jobId: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(`/api/generation-jobs/${encodeURIComponent(jobId)}/progress`, {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw new Error(`The progress read answered ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Reads one job on the cadence until `hasEnded` says its reading is the last, or the
 * returned stop runs. `immediate` reads once at the start, for a job with no reading yet.
 */
export function pollJobReading<T>(
  jobId: string,
  hasEnded: (reading: T) => boolean,
  onReading: (reading: T) => void,
  onFailure: () => void,
  { immediate = false }: { immediate?: boolean } = {},
): () => void {
  let stopped = false;
  let issued = 0;
  let applied = 0;
  let out: { ctrl: AbortController; since: number } | null = null;

  const tick = () => {
    if (out) {
      if (Date.now() - out.since < STALL_MS) return;
      out.ctrl.abort();
    }
    const seq = ++issued;
    const mine = { ctrl: new AbortController(), since: Date.now() };
    out = mine;
    const current = () => !stopped && seq > applied;
    fetchJobReading<T>(jobId, mine.ctrl.signal)
      .then((reading) => {
        if (!current()) return;
        applied = seq;
        if (hasEnded(reading)) stop();
        onReading(reading);
      })
      .catch(() => {
        if (current()) onFailure();
      })
      .finally(() => {
        if (out === mine) out = null;
      });
  };

  const timer = setInterval(tick, POLL_MS);
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    out?.ctrl.abort();
  };
  if (immediate) tick();
  return stop;
}

/** Read the server render again on the same cadence: with no job named yet, and while the
 *  finished build's deploy is going online. */
export function useServerPoll(enabled: boolean): void {
  const { pending, retry } = useServerRetry();
  const latest = useRef({ pending, retry });
  useEffect(() => {
    latest.current = { pending, retry };
  });
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => {
      if (!latest.current.pending) latest.current.retry();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [enabled]);
}

export interface GenerationProgress {
  /** The newest reading of this job; null before there is one. */
  reading: GenerationJobProgressDto | null;
  /** A read failed and no reading was ever had. */
  unreadable: boolean;
}

export function useGenerationProgress({
  jobId,
  initial,
  launchFailed,
}: {
  /** Null while the build names no job. */
  jobId: string | null;
  /** The reading the server rendered with. */
  initial: GenerationJobProgressDto | null;
  /** The launch ended failed, so no job will ever be named. */
  launchFailed: boolean;
}): GenerationProgress {
  // Both keyed by job, so a new job starts from its own first reading with no reset.
  const [polled, setPolled] = useState<GenerationJobProgressDto | null>(null);
  const [failedJobId, setFailedJobId] = useState<string | null>(null);

  const seeded = initial?.jobId === jobId ? initial : null;
  const reading = polled !== null && polled.jobId === jobId ? polled : seeded;
  const ended = launchFailed || (reading !== null && isTerminalProgress(reading.state));

  useEffect(() => {
    if (jobId === null || ended) return;
    return pollJobReading<GenerationJobProgressDto>(
      jobId,
      (next) => isTerminalProgress(next.state),
      setPolled,
      () => setFailedJobId(jobId),
    );
  }, [jobId, ended]);
  useServerPoll(jobId === null && !ended);

  return { reading, unreadable: reading === null && jobId !== null && failedJobId === jobId };
}
