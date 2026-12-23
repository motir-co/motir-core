'use client';

import { useEffect, useRef } from 'react';
import { Clock, CreditCard, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { useWaysOn, type WayOn } from './useWaysOn';

// THE STOPPED STATES of the build page (Story MOTIR-8364 · MOTIR-13278, design MOTIR-8369):
// a failed job, a job stopped for no credit, a launch that never made a job, and a job that
// has gone quiet. Which one it is was declared by the server; nothing here holds a timer.

export type StoppedState = 'failed' | 'stopped_for_no_credit' | 'launch_failed' | 'stalled';

/** The one stopped state the two readings declare, or null while the build is not stopped. */
export function stoppedStateOf(
  reading: GenerationJobProgressDto | null,
  outcome: BuildRecordDTO['outcome'] | null,
): StoppedState | null {
  switch (reading?.state) {
    case 'failed':
    case 'stopped_for_no_credit':
    case 'stalled':
      return reading.state;
    // A finished job is a finished build, whatever its record says.
    case 'succeeded':
      return null;
    default:
      return outcome === 'failed' ? 'launch_failed' : null;
  }
}

interface Face {
  heading: 'generationFailed' | 'noCredit' | 'launchFailed' | 'stalled';
  marker: 'failed' | 'stopped' | 'inProgress';
  tint: 'rose' | 'peach';
  /** A stalled build may still report, so it is said politely; the others interrupt. */
  role: 'alert' | 'status';
  Icon: LucideIcon;
}

const FACES: Record<StoppedState, Face> = {
  failed: {
    heading: 'generationFailed',
    marker: 'failed',
    tint: 'rose',
    role: 'alert',
    Icon: TriangleAlert,
  },
  launch_failed: {
    heading: 'launchFailed',
    marker: 'failed',
    tint: 'rose',
    role: 'alert',
    Icon: TriangleAlert,
  },
  stopped_for_no_credit: {
    heading: 'noCredit',
    marker: 'stopped',
    tint: 'peach',
    role: 'alert',
    Icon: CreditCard,
  },
  stalled: { heading: 'stalled', marker: 'inProgress', tint: 'peach', role: 'status', Icon: Clock },
};

/** What stopped, where, and why in words. A line with nothing recorded is left out. */
function StoppedNotice({
  state,
  reading,
  reason,
}: {
  state: StoppedState;
  reading: GenerationJobProgressDto | null;
  reason: string | null;
}) {
  const t = useTranslations('apps.stopped');
  const tp = useTranslations('apps.progress');
  const { heading, marker, tint, role, Icon } = FACES[state];
  const stage = reading?.currentStage ? tp(`stage.${reading.currentStage}`) : null;
  const words = reason?.trim();
  return (
    <Card role={role} data-stopped={state} tint={tint}>
      <div className="flex items-start gap-3 text-(--el-text-strong)">
        <Icon aria-hidden className="mt-1 size-5 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
          <h1 className="font-serif text-2xl break-words">{t(heading)}</h1>
          <Pill tone="neutral">{tp(`marker.${marker}`)}</Pill>
          {stage && state === 'failed' ? (
            <p className="text-sm">{t('failingStage', { stage })}</p>
          ) : null}
          {stage && state === 'stalled' ? (
            <p className="text-sm">
              <span className="block text-xs">{tp('current')}</span>
              {stage}
            </p>
          ) : null}
          {words ? <p className="text-sm break-words">{t('reason', { reason: words })}</p> : null}
        </div>
      </div>
    </Card>
  );
}

/** Try again and Make a plan, with the notice and its retry when a press did not go through. */
function WaysOn() {
  const t = useTranslations('apps.stopped');
  const tc = useTranslations('onboarding.choice.error');
  const { pending, failed, go } = useWaysOn();
  const retryRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (failed) retryRef.current?.focus();
  }, [failed]);
  const control = (way: WayOn) => ({
    loading: pending === way,
    disabled: pending !== null,
    onClick: () => go(way),
  });
  return (
    <>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button {...control('tryAgain')}>{t('tryAgain')}</Button>
        <Button variant="secondary" {...control('makePlan')}>
          {t('makePlan')}
        </Button>
      </div>
      {failed ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-(--radius-card) border border-(--el-danger) bg-(--el-danger-surface) p-(--spacing-card-padding-12) text-(--el-text-strong)"
        >
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-(--el-danger-on-surface)" />
          <span className="mr-auto text-sm">{tc('record')}</span>
          <Button ref={retryRef} variant="secondary" size="sm" onClick={() => go(failed)}>
            {tc('retry')}
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function BuildStoppedStates({
  state,
  reading,
  launchFailureMessage,
}: {
  state: StoppedState;
  reading: GenerationJobProgressDto | null;
  /** The build record's recorded failure, for a launch that made no job. */
  launchFailureMessage: string | null;
}) {
  const reason = state === 'launch_failed' ? launchFailureMessage : (reading?.reason ?? null);
  return (
    <>
      <StoppedNotice state={state} reading={reading} reason={reason} />
      <WaysOn />
    </>
  );
}
