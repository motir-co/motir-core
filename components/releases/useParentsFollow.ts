'use client';

import { useCallback, useEffect, useRef } from 'react';
import type { ReleaseCardsReviewDto } from '@/lib/dto/releases';

/**
 * ⚠️ A PARENT FOLLOWS ITS CHILDREN AFTER THE SAVE, NOT IN IT (MOTIR-13917): its status is
 * worked out by a job that starts once the save is stored, so what a list reads at once can
 * still show the old one. The list is therefore read again a little later, twice, and only
 * when started cards went back to To Do.
 */
export const PARENTS_FOLLOW_AFTER_MS = [1_500, 6_000] as const;

export function useParentsFollow(readAgain: () => void): (saved: ReleaseCardsReviewDto) => void {
  const latest = useRef(readAgain);
  useEffect(() => {
    latest.current = readAgain;
  });
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return useCallback((saved) => {
    timers.current.forEach(clearTimeout);
    timers.current =
      saved.movesToToDo.length > 0
        ? PARENTS_FOLLOW_AFTER_MS.map((ms) => setTimeout(() => latest.current(), ms))
        : [];
  }, []);
}
