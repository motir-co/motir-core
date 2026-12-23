'use client';

import { useSyncExternalStore } from 'react';
import { useNow, useTranslations } from 'next-intl';

const SECOND_MS = 1000;
const wholeSecond = () => Math.floor(Date.now() / SECOND_MS) * SECOND_MS;
const everySecond = (onTick: () => void) => {
  const timer = setInterval(onTick, SECOND_MS);
  return () => clearInterval(timer);
};
const never = () => () => {};

/** `mm:ss`, with hours in front once there is one. Never less than zero. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / SECOND_MS));
  const two = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const rest = `${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`;
  return hours > 0 ? `${two(hours)}:${rest}` : rest;
}

/** How long the build has taken: ticking while it runs, held at its end once it ended.
 *  `role="timer"` names it without announcing every second. */
export function BuildElapsedTime({
  startedAt,
  endedAt,
}: {
  startedAt: string;
  endedAt: string | null;
}) {
  const t = useTranslations('apps.progress');
  // The request's own instant, so the server render and hydration agree.
  const renderedAt = useNow().getTime();
  const now = useSyncExternalStore(
    endedAt === null ? everySecond : never,
    wholeSecond,
    () => renderedAt,
  );
  const until = endedAt === null ? now : Date.parse(endedAt);
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <span className="text-sm text-(--el-text-secondary)">{t('elapsedLabel')}</span>
      <span
        role="timer"
        aria-label={t('elapsedLabel')}
        className="font-mono text-2xl text-(--el-text) tabular-nums"
      >
        {formatElapsed(until - Date.parse(startedAt))}
      </span>
    </div>
  );
}
