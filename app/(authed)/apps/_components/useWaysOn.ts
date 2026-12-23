'use client';

import { useState, useTransition } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { makePlanAction, tryAgainAction } from '../_actions';

export type WayOn = 'tryAgain' | 'makePlan';

const ACTIONS = { tryAgain: tryAgainAction, makePlan: makePlanAction };

/** One press at a time, and which one failed. A success is the action's own redirect. */
export function useWaysOn() {
  const [busy, startTransition] = useTransition();
  const [pressed, setPressed] = useState<WayOn | null>(null);
  const [failed, setFailed] = useState<WayOn | null>(null);

  const go = (way: WayOn) => {
    setFailed(null);
    setPressed(way);
    startTransition(async () => {
      try {
        const result = await ACTIONS[way]();
        if (result?.ok === false) setFailed(way);
      } catch (error) {
        // The redirect arrives here as a throw, and is the router's to handle.
        unstable_rethrow(error);
        setFailed(way);
      }
    });
  };
  return { pending: busy ? pressed : null, failed, go };
}
