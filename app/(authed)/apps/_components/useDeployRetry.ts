'use client';

import { useState, useTransition } from 'react';
import { retryDeployAction } from '../_actions';
import { useServerRetry } from './useServerRetry';

/** `refused`: the person may not. `failed`: the call did not go through. */
export type DeployRetryProblem = 'refused' | 'failed';

/**
 * Put the app online again. One press at a time. A deploy that has already moved, or is no
 * longer the newest, is not a problem to report: the page reads itself again and shows
 * where it is now.
 */
export function useDeployRetry(deployId: string | null, onMoved: () => void) {
  const [calling, startTransition] = useTransition();
  const { pending: rereading, retry: reread } = useServerRetry();
  const [problem, setProblem] = useState<DeployRetryProblem | null>(null);

  const press = () => {
    setProblem(null);
    startTransition(async () => {
      try {
        const result = await retryDeployAction(deployId);
        if (!result.ok && result.code === 'FORBIDDEN') return setProblem('refused');
        if (!result.ok && result.code === 'FAILED') return setProblem('failed');
        reread();
        onMoved();
      } catch {
        setProblem('failed');
      }
    });
  };
  return { busy: calling || rereading, problem, press };
}
