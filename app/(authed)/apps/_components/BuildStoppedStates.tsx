'use client';

import { Clock, CreditCard, Pause, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import { CreateProjectNotAllowed } from '@/components/projects/CreateProjectNotAllowed';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { ActionFailedAlert } from './ActionFailedAlert';
import { StoppedFacts } from './StoppedFacts';
import { useWaysOn, type WayOn } from './useWaysOn';

// THE STOPPED STATES of the build page (Story MOTIR-8364 · MOTIR-13278, design MOTIR-8369):
// a failed job, a job stopped for no credit, a launch that never made a job, a job that has
// gone quiet, and a job a person stopped (MOTIR-13752). Which one it is was declared by the server; nothing here holds a timer.

export type StoppedState =
  | 'failed'
  | 'stopped_for_no_credit'
  | 'launch_failed'
  | 'stalled'
  | 'stopped';

/** The one stopped state the two readings declare, or null while the build is not stopped. */
export function stoppedStateOf(
  reading: GenerationJobProgressDto | null,
  outcome: BuildRecordDTO['outcome'] | null,
): StoppedState | null {
  switch (reading?.state) {
    case 'failed':
    case 'stopped_for_no_credit':
    case 'stalled':
    case 'stopped':
      return reading.state;
    // A finished job is a finished build, whatever its record says.
    case 'succeeded':
      return null;
    default:
      return outcome === 'failed' ? 'launch_failed' : null;
  }
}

interface Face {
  heading:
    | 'stopped.generationFailed'
    | 'stopped.noCredit'
    | 'stopped.launchFailed'
    | 'stopped.stalled'
    | 'stop.stoppedHeading';
  marker: 'failed' | 'stopped' | 'inProgress';
  tint: 'rose' | 'peach';
  /** A stalled build may still report, and a person asked for a stop, so both are said
   *  politely; the others interrupt. */
  role: 'alert' | 'status';
  Icon: LucideIcon;
}

const FACES: Record<StoppedState, Face> = {
  failed: {
    heading: 'stopped.generationFailed',
    marker: 'failed',
    tint: 'rose',
    role: 'alert',
    Icon: TriangleAlert,
  },
  launch_failed: {
    heading: 'stopped.launchFailed',
    marker: 'failed',
    tint: 'rose',
    role: 'alert',
    Icon: TriangleAlert,
  },
  stopped_for_no_credit: {
    heading: 'stopped.noCredit',
    marker: 'stopped',
    tint: 'peach',
    role: 'alert',
    Icon: CreditCard,
  },
  stalled: {
    heading: 'stopped.stalled',
    marker: 'inProgress',
    tint: 'peach',
    role: 'status',
    Icon: Clock,
  },
  stopped: {
    heading: 'stop.stoppedHeading',
    marker: 'stopped',
    tint: 'peach',
    role: 'status',
    Icon: Pause,
  },
};

/** The stages a stopped build finished: those it reached before the one it stopped at. */
function finishedStages(reading: GenerationJobProgressDto) {
  const reached = new Set(reading.events.map((event) => event.stage));
  return GENERATION_STAGES.filter((stage) => reached.has(stage) && stage !== reading.currentStage);
}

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
  const ta = useTranslations('apps');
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
          <h1 className="font-serif text-2xl break-words">{ta(heading)}</h1>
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
          {reading && state === 'stopped' ? (
            <div className="flex flex-col gap-1 text-sm">
              <StoppedFacts
                finished={finishedStages(reading).map((done) => tp(`stage.${done}`))}
                creditsSpent={reading.creditsSpent}
                stoppedByName={reading.stoppedByName}
              />
            </div>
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
        <ActionFailedAlert
          message={tc('record')}
          retryLabel={tc('retry')}
          onRetry={() => go(failed)}
        />
      ) : null}
    </>
  );
}

export function BuildStoppedStates({
  state,
  reading,
  launchFailureMessage,
  canCreateProject,
}: {
  state: StoppedState;
  reading: GenerationJobProgressDto | null;
  /** The build record's recorded failure, for a launch that made no job. */
  launchFailureMessage: string | null;
  /** False withholds both ways on, which each start a new project, and says who can. */
  canCreateProject: boolean;
}) {
  const t = useTranslations('shell.project');
  // A stop a person asked for has no reason to give: its own lines say what happened.
  const recorded = state === 'stopped' ? null : (reading?.reason ?? null);
  const reason = state === 'launch_failed' ? launchFailureMessage : recorded;
  return (
    <>
      <StoppedNotice state={state} reading={reading} reason={reason} />
      {canCreateProject ? <WaysOn /> : <CreateProjectNotAllowed message={t('whoCanCreate')} />}
    </>
  );
}
