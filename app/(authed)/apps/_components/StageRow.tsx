import type { ReactNode } from 'react';
import { Check, Pause, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

// THE STAGE MARKER GRAMMAR (Story MOTIR-8364 · MOTIR-13277; shared since MOTIR-13585): one
// set of marks, tokens and words for the first build's five stages and a change's four.

export type StageMark = 'done' | 'inProgress' | 'waiting' | 'failed' | 'stopped';

const DISC = 'grid size-6 shrink-0 place-items-center rounded-full text-(--el-text-strong)';

/** State by shape, by words and by colour: a check, a ring with a dot, an empty ring. */
export function StageMarker({ mark, label }: { mark: StageMark; label: string }) {
  const glyph = 'size-3.5';
  switch (mark) {
    case 'done':
      return (
        <span role="img" aria-label={label} className={`${DISC} bg-(--el-tint-mint)`}>
          <Check aria-hidden className={glyph} />
        </span>
      );
    case 'inProgress':
      return (
        <span role="img" aria-label={label} className={`${DISC} border-2 border-(--el-accent)`}>
          <span className="size-2 rounded-full bg-(--el-accent)" />
        </span>
      );
    case 'failed':
      return (
        <span role="img" aria-label={label} className={`${DISC} bg-(--el-tint-rose)`}>
          <X aria-hidden className={glyph} />
        </span>
      );
    case 'stopped':
      return (
        <span role="img" aria-label={label} className={`${DISC} bg-(--el-tint-peach)`}>
          <Pause aria-hidden className={glyph} />
        </span>
      );
    case 'waiting':
      return (
        <span
          role="img"
          aria-label={label}
          className={`${DISC} border border-(--el-border-strong)`}
        />
      );
  }
}

/** One stage: its marker over the line to the next one, its label, and what stands under it. */
export function StageRow({
  id,
  label,
  mark,
  current,
  last = false,
  children,
}: {
  id: string;
  label: string;
  mark: StageMark;
  current: boolean;
  last?: boolean;
  children?: ReactNode;
}) {
  const t = useTranslations('apps.progress');
  return (
    <li
      data-stage={id}
      data-mark={mark}
      aria-current={current ? 'step' : undefined}
      className="flex gap-3"
    >
      <div className="flex flex-col items-center">
        <StageMarker mark={mark} label={t(`marker.${mark}`)} />
        {last ? null : <span aria-hidden className="my-1 w-px flex-1 bg-(--el-border)" />}
      </div>
      <div className={`min-w-0 flex-1 ${last ? '' : 'pb-5'}`}>
        <p
          className={`text-sm leading-6 break-words ${
            mark === 'waiting' ? 'text-(--el-text-secondary)' : 'font-medium text-(--el-text)'
          }`}
        >
          {label}
        </p>
        {current && mark === 'inProgress' ? (
          <p className="text-xs text-(--el-text-secondary)">{t('current')}</p>
        ) : null}
        {children}
      </div>
    </li>
  );
}
