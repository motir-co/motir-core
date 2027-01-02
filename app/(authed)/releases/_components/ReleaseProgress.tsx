'use client';

import { useId } from 'react';
import { useTranslations } from 'next-intl';
import type { ReleaseProgressDto } from '@/lib/dto/releases';

// How far a release is (MOTIR-13921): always the whole of it, whichever page of cards is
// open. The words say it, and the bar only repeats them.

function Meter({
  label,
  done,
  total,
  note,
}: {
  label: string;
  done: number;
  total: number;
  note?: string;
}) {
  const t = useTranslations('releases.page');
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <p
        id={id}
        className="m-0 flex flex-wrap items-baseline justify-between gap-x-3 text-sm text-(--el-text)"
      >
        <span className="font-medium">{label}</span> <span>{t('done', { done, total })}</span>
      </p>
      <div
        role="progressbar"
        aria-labelledby={id}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        className="h-2 w-full overflow-hidden rounded-(--radius-badge) bg-(--el-muted)"
      >
        <div
          className="h-full bg-(--el-success)"
          style={{ width: `${total === 0 ? 0 : (done / total) * 100}%` }}
        />
      </div>
      {note ? <p className="m-0 text-xs text-(--el-text-secondary)">{note}</p> : null}
    </div>
  );
}

export function ReleaseProgress({ progress }: { progress: ReleaseProgressDto }) {
  const t = useTranslations('releases.page');
  const id = useId();
  const { cards, doneCards, points, donePoints, cardsWithoutPoints } = progress;
  return (
    <section
      aria-labelledby={id}
      data-surface="card"
      className="flex flex-col gap-4 rounded-(--radius-card) border border-(--el-border) bg-(--el-card) p-(--spacing-card-padding-16) shadow-(--shadow-card)"
    >
      <h2 id={id} className="m-0 font-sans text-sm font-semibold text-(--el-text)">
        {t('progress')}
      </h2>
      <div className="grid gap-5 md:grid-cols-2 md:gap-8">
        <Meter label={t('cards')} done={doneCards} total={cards} />
        {/* No bar without points: an empty one would read as nothing done. */}
        {cardsWithoutPoints === cards ? (
          <div className="flex flex-col gap-1.5 text-sm">
            <p className="m-0 font-medium text-(--el-text)">{t('points')}</p>
            <p className="m-0 text-(--el-text-secondary)">{t('noPoints')}</p>
          </div>
        ) : (
          <Meter
            label={t('points')}
            done={donePoints}
            total={points}
            note={
              cardsWithoutPoints > 0 ? t('withoutPoints', { count: cardsWithoutPoints }) : undefined
            }
          />
        )}
      </div>
    </section>
  );
}
