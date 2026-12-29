'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeRunReadingDto } from '@/lib/dto/changeRun';
import { changeRunPhaseOf, isSettledChangeRun, type ChangeRunPhase } from './changeRunPhase';
import { fetchJobReading, pollJobReading, useServerPoll } from './useGenerationProgress';
import { useServerRetry } from './useServerRetry';

// THE CHANGE RUN'S POLL (Story MOTIR-9816 · MOTIR-13585). The read policy is the build
// page's, through the same `pollJobReading`: no read behind one in flight, one still out
// after the stall abandoned, an older answer dropped, the last reading kept through a
// failed tick, everything aborted on unmount and on a new change.
//
// ⚠️ ITS STOP IS NOT THE JOB'S END. A change job that ended succeeded is still on its way
// online, and reads live only once the deploy of its commit is online. So the poll stops on
// live, failed, stopped for no credit or stopped by a person, and on nothing earlier.

/** The run has ended, or cannot be placed: neither is read again by the clock. */
function hasEnded(reading: ChangeRunReadingDto): boolean {
  const { state } = changeRunPhaseOf(reading);
  return state === 'unreadable' || isSettledChangeRun(state);
}

/** The change's job succeeded and its commit is not online yet. */
function goingOnline(reading: ChangeRunReadingDto | null): boolean {
  return reading?.status === 'succeeded' && !hasEnded(reading);
}

export interface ChangeRunStatusState {
  /** The change job this follows; null when the app has no current change. */
  jobId: string | null;
  /** The newest reading of that job; null before there is one. */
  reading: ChangeRunReadingDto | null;
  phase: ChangeRunPhase;
  /** A read failed and no reading of this job was ever had. */
  unreadable: boolean;
  /** A read asked for by a press is out. */
  refreshing: boolean;
  /** Read the job once more now: after a retry moved it, or after a read failed. */
  refresh: () => void;
  /** Follow another change job: the one a retry just started. */
  follow: (jobId: string) => void;
}

export function useChangeRunStatus({
  initial,
  startedJobId,
  onSettled,
}: {
  /** The current change's reading as the server rendered it; null when there is none. */
  initial: ChangeRunReadingDto | null;
  /** The job of a change this browser saw start after that render; null when none. */
  startedJobId: string | null;
  /** Told once when a run this page followed ends: what may be confirmed can change with it. */
  onSettled: () => void;
}): ChangeRunStatusState {
  const initialJobId = initial?.jobId ?? null;
  // The job followed is whichever source named a new one last: the server render, the
  // conversation that just confirmed a change, or the retry that just started one.
  const [followed, setFollowed] = useState(startedJobId ?? initialJobId);
  const [seen, setSeen] = useState({ initialJobId, startedJobId });
  if (seen.initialJobId !== initialJobId || seen.startedJobId !== startedJobId) {
    setSeen({ initialJobId, startedJobId });
    const named = seen.startedJobId !== startedJobId ? startedJobId : initialJobId;
    if (named !== null) setFollowed(named);
  }

  const [polled, setPolled] = useState<ChangeRunReadingDto | null>(null);
  const [failedJobId, setFailedJobId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const { retry: reread } = useServerRetry();
  const rereadRef = useRef(reread);
  useEffect(() => {
    rereadRef.current = reread;
  });

  const jobId = followed;
  const seeded = initial !== null && initial.jobId === jobId ? initial : null;
  const reading = polled !== null && polled.jobId === jobId ? polled : seeded;
  const phase = changeRunPhaseOf(reading);
  const ended = reading !== null && hasEnded(reading);
  const hasReading = reading !== null;

  /** A reading the clock or a press brought: the page reads itself once the run settles,
   *  which is how the preview comes to open the version the change put online. */
  const take = useCallback((next: ChangeRunReadingDto) => {
    setPolled(next);
    if (isSettledChangeRun(changeRunPhaseOf(next).state)) rereadRef.current();
  }, []);

  useEffect(() => {
    if (jobId === null || ended) return;
    return pollJobReading<ChangeRunReadingDto>(jobId, hasEnded, take, () => setFailedJobId(jobId), {
      immediate: !hasReading,
    });
  }, [jobId, ended, hasReading, take]);
  useServerPoll(goingOnline(reading));

  // The end is told once per run, whichever read brought it, and never for a run that had
  // already ended when the page first drew it.
  const settled = isSettledChangeRun(phase.state);
  const openJobId = useRef<string | null>(null);
  const onSettledRef = useRef(onSettled);
  useEffect(() => {
    onSettledRef.current = onSettled;
  });
  useEffect(() => {
    if (!settled) {
      openJobId.current = jobId;
      return;
    }
    if (openJobId.current !== jobId) return;
    openJobId.current = null;
    onSettledRef.current();
  }, [settled, jobId]);

  const unmounted = useRef(new AbortController());
  useEffect(() => {
    const ctrl = new AbortController();
    unmounted.current = ctrl;
    return () => ctrl.abort();
  }, []);

  const refresh = useCallback(() => {
    if (jobId === null) return;
    const { signal } = unmounted.current;
    setRefreshing(true);
    setFailedJobId(null);
    fetchJobReading<ChangeRunReadingDto>(jobId, signal)
      .then(take, () => {
        if (!signal.aborted) setFailedJobId(jobId);
      })
      .finally(() => {
        if (!signal.aborted) setRefreshing(false);
      });
  }, [jobId, take]);

  return {
    jobId,
    reading,
    phase,
    unreadable: reading === null && jobId !== null && failedJobId === jobId,
    refreshing,
    refresh,
    follow: setFollowed,
  };
}
