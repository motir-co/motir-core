'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';

// The Change conversation's turn shells (design/build-directly § 17.6): the person's turn
// on the surface fill, Motir's on the card fill, one border and one radius for both.

const SHELL =
  'max-w-full rounded-(--radius-card) border border-(--el-border) px-(--spacing-control-x-12) py-(--spacing-control-y-8) text-sm break-words text-(--el-text)';

/** What the person wrote, in their words. */
export function PersonTurn({ children }: { children: ReactNode }) {
  return (
    <div data-turn="user" className={`${SHELL} self-end bg-(--el-surface) whitespace-pre-wrap`}>
      {children}
    </div>
  );
}

/** One of Motir's turns. `kind` names what it is for a test and for nothing else. A `wide`
 *  turn takes the thread's width, so what it holds stays put while its words change. */
export function MotirTurn({
  kind,
  wide = false,
  children,
}: {
  kind: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-turn="assistant"
      data-kind={kind}
      className={`${SHELL} ${wide ? 'w-full' : ''} flex flex-col items-start gap-2 self-start bg-(--el-card)`}
    >
      {children}
    </div>
  );
}

/** Motir has the person's turn and has not answered yet. The caret moves only for a person
 *  who has not asked for less motion. */
export function ThinkingTurn() {
  const t = useTranslations('apps.change');
  return (
    <div
      role="status"
      data-turn="thinking"
      className={`${SHELL} flex items-center gap-2 self-start bg-(--el-card) text-(--el-text-secondary)`}
    >
      <span aria-hidden className="h-4 w-0.5 shrink-0 bg-(--el-accent) motion-safe:animate-pulse" />
      {t('thinking')}
    </div>
  );
}
