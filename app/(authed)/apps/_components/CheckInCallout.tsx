'use client';

import { useRef, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { ActionFailedAlert } from './ActionFailedAlert';
import { askJob } from './askJob';
import { PendingButton } from './PendingButton';

// THE 80% CHECK-IN (Story MOTIR-13273 · MOTIR-13753; design/build-directly § 4 and § 22): the
// pause and its two answers, for a first build in the page's notices and for a change in its
// own turn. The surface draws it while the reading says the job is paused, and only then.
//
// ⚠️ NOTHING HERE ENDS THE PAUSE. An accepted answer leaves the pressed control pending until
// a reading says the job moved, which is also how an answer given elsewhere clears this.

type CheckInAnswer = 'keep_building' | 'finish_up';

export function CheckInCallout({
  jobId,
  canDeploy,
  withStatus = false,
}: {
  jobId: string;
  /** False withholds both answers and draws nothing in their place. */
  canDeploy: boolean;
  /** Say that the build is paused here, where no line of the surface's own does. */
  withStatus?: boolean;
}) {
  const t = useTranslations('apps.checkIn');
  const bandRef = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState<CheckInAnswer | null>(null);
  const [failed, setFailed] = useState<{ answer: CheckInAnswer; times: number } | null>(null);

  const send = (answer: CheckInAnswer) => {
    if (pending) return;
    setPending(answer);
    void askJob(jobId, 'check-in', { answer }).then((accepted) => {
      if (!accepted) {
        setPending(null);
        setFailed((last) => ({ answer, times: (last?.times ?? 0) + 1 }));
        return;
      }
      // The retry that went through goes away, and both controls are still out.
      if (failed) bandRef.current?.focus();
      setFailed(null);
    });
  };
  const control = (answer: CheckInAnswer) => ({
    size: 'sm' as const,
    pending: pending === answer,
    disabled: pending !== null,
  });

  return (
    <>
      <div
        ref={bandRef}
        role="status"
        tabIndex={-1}
        data-check-in
        className="@container w-full rounded-(--radius-card) border border-(--el-border-soft) bg-(--el-tint-peach) p-(--spacing-card-padding-12) text-(--el-text-strong) focus:outline-none"
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-start gap-3">
            <TriangleAlert aria-hidden className="mt-0.5 size-5 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-semibold break-words">{t('title')}</p>
              {withStatus ? <p className="mt-1 text-sm break-words">{t('pausedStatus')}</p> : null}
              <p className="mt-1 text-sm leading-relaxed break-words">{t('body')}</p>
            </div>
          </div>
          {canDeploy ? (
            <div className="flex flex-col gap-2 @min-[16rem]:flex-row @min-[16rem]:flex-wrap">
              <PendingButton {...control('keep_building')} onClick={() => send('keep_building')}>
                {t('keepBuilding')}
              </PendingButton>
              <PendingButton
                variant="secondary"
                {...control('finish_up')}
                onClick={() => send('finish_up')}
              >
                {t('finishUp')}
              </PendingButton>
            </div>
          ) : null}
        </div>
      </div>
      {failed ? (
        <div className="w-full">
          <ActionFailedAlert
            key={failed.times}
            message={t('actionFailed')}
            retryLabel={t('retry')}
            onRetry={() => send(failed.answer)}
          />
        </div>
      ) : null}
    </>
  );
}
