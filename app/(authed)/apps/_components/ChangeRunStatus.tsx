'use client';

import { useId, useState } from 'react';
import Link from 'next/link';
import { ExternalLink, Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button, buttonVariants } from '@/components/ui/Button';
import { ErrorState } from '@/components/ui/ErrorState';
import type { ChangeRunReadingDto, ChangeRunStage } from '@/lib/dto/changeRun';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { CHANGE_STAGES } from '@/lib/hosting/changeStageEvents';
import { directDeployFailureLabel } from '@/lib/hosting/directDeployFailure';
import { ActionFailedAlert } from './ActionFailedAlert';
import { BuildActivityList } from './BuildActivityList';
import { MotirTurn } from './ChangeTurn';
import { CheckInCallout } from './CheckInCallout';
import type { ChangeRunPhase } from './changeRunPhase';
import { StageRow } from './StageRow';
import { StoppedFacts } from './StoppedFacts';
import { useChangeRunStatus } from './useChangeRunStatus';
import { useDeployRetry } from './useDeployRetry';
import { useStopBuild } from './useStopBuild';

// THE CHANGE RUN STATUS (Story MOTIR-9816 · MOTIR-13585; design/build-directly § 17). Motir's
// turn after a change is confirmed, and the thread's last entry while the app has a current
// change: the four stages a change can touch, what the run is doing, and what a person may
// do about a run that ended badly. It renders `changeRunPhaseOf`'s decision and makes none.
//
// ⚠️ NOTHING HERE PUTS A CHANGE ONLINE. A written change goes online by itself. The one
// control starts a run again after one failed, on the person's press, through the server.

/** Where a person who can tops up credit. */
export const BILLING_SETTINGS_HREF = '/settings/organization/billing';

const RETRY_ROUTE = '/api/apps/change/retry';

type RetryProblem = 'read_only' | 'no_credit' | 'budget' | 'failed';

/** Ask for a failed change again. One press at a time; the server decides who may. */
function useChangeRetry(
  projectId: string,
  onStarted: (jobId: string) => void,
  onExpired: () => void,
) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<RetryProblem | null>(null);

  const press = (changeJobId: string) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    fetch(RETRY_ROUTE, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ changeJobId, projectId }),
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as { jobId?: string; code?: string };
        if (res.ok && body.jobId) return onStarted(body.jobId);
        // The conversation reads itself again and says so in the composer's place.
        if (body.code === 'change_app_expired') return onExpired();
        if (res.status === 403) return setProblem('read_only');
        if (res.status === 402) {
          return setProblem(body.code === 'budget_exhausted' ? 'budget' : 'no_credit');
        }
        setProblem('failed');
      })
      .catch(() => setProblem('failed'))
      .finally(() => setBusy(false));
  };
  return { busy, problem, press };
}

function WhoCanLine() {
  const t = useTranslations('apps.deploy');
  return (
    <p data-who-can className="flex items-start gap-2 break-words">
      <Lock aria-hidden className="mt-0.5 size-4 shrink-0" />
      {t('whoCan')}
    </p>
  );
}

const NOTE =
  'flex w-full flex-col items-start gap-2 rounded-(--radius-card) p-(--spacing-card-padding-12) text-sm text-(--el-text-strong)';

/** A run that failed: where, what it cost, what still runs, and the retry the reading allows. */
function FailedRun({
  projectId,
  reading,
  stage,
  canDeploy,
  appExpired,
  onStarted,
  onExpired,
  onMoved,
}: {
  projectId: string;
  reading: ChangeRunReadingDto;
  stage: string;
  canDeploy: boolean;
  appExpired: boolean;
  onStarted: (jobId: string) => void;
  onExpired: () => void;
  onMoved: () => void;
}) {
  const t = useTranslations('apps.change');
  const td = useTranslations('apps.deploy');
  const change = useChangeRetry(projectId, onStarted, onExpired);
  const deploy = useDeployRetry(reading.deploy?.id ?? null, onMoved);
  const viaDeploy = reading.canRetryDeploy;
  // An app that has expired cannot be tried again by anyone, so neither line is drawn.
  const offered = !appExpired && (viaDeploy || reading.canRetryChange);
  const refused = viaDeploy ? deploy.problem === 'refused' : change.problem === 'read_only';
  const busy = viaDeploy ? deploy.busy : change.busy;
  const press = () => (viaDeploy ? deploy.press() : change.press(reading.jobId));
  const failedCall = viaDeploy ? deploy.problem === 'failed' : change.problem === 'failed';
  const credit = change.problem === 'no_credit' || change.problem === 'budget';

  return (
    <>
      <div role="alert" data-run-note="failed" className={`${NOTE} bg-(--el-tint-rose)`}>
        <p className="font-medium break-words">{t('run.failedHeading', { stage })}</p>
        <p className="break-words">
          {reading.creditsSpent === null
            ? t('run.previousVersion')
            : t('run.failedBody', { credits: reading.creditsSpent })}
        </p>
        {appExpired ? null : refused || (!offered && !canDeploy) ? (
          <WhoCanLine />
        ) : offered ? (
          <Button size="sm" loading={busy} disabled={busy} onClick={press}>
            {t('run.retry')}
          </Button>
        ) : null}
        {credit ? (
          <p data-refusal={change.problem} className="break-words">
            {t(change.problem === 'budget' ? 'refusal.budgetBody' : 'refusal.noCreditBody')}
          </p>
        ) : null}
      </div>
      {failedCall ? (
        <ActionFailedAlert
          message={viaDeploy ? td('actionFailed') : t('actionFailed')}
          retryLabel={viaDeploy ? td('retry') : t('retry')}
          onRetry={press}
        />
      ) : null}
    </>
  );
}

/** The run stopped because the organisation ran out of credit. */
function StoppedRun({ reading, stage }: { reading: ChangeRunReadingDto; stage: string }) {
  const t = useTranslations('apps.change.run');
  const ts = useTranslations('apps.stopped');
  return (
    <div role="alert" data-run-note="stopped" className={`${NOTE} bg-(--el-tint-peach)`}>
      <p className="font-medium break-words">{ts('noCredit')}</p>
      <p className="break-words">
        {reading.creditsSpent === null
          ? t('stoppedBodyNoCredits', { stage })
          : t('stoppedBody', { stage, credits: reading.creditsSpent })}
      </p>
      <Link
        href={BILLING_SETTINGS_HREF}
        className={buttonVariants({ variant: 'secondary', size: 'sm' })}
      >
        {t('topUp')}
      </Link>
    </div>
  );
}

/** A person stopped the run. It carries no control: the app still runs, and the composer is
 *  beside this turn. */
function PersonStoppedRun({
  reading,
  phase,
}: {
  reading: ChangeRunReadingDto;
  phase: ChangeRunPhase;
}) {
  const t = useTranslations('apps.change');
  const ts = useTranslations('apps.stop');
  const finished = phase.rows.filter((row) => row.mark === 'done').map((row) => row.stage);
  return (
    <div role="status" data-run-note="stopped_by_person" className={`${NOTE} bg-(--el-tint-peach)`}>
      <p className="font-medium break-words">{ts('stoppedHeading')}</p>
      <StoppedFacts
        finished={finished.map((stage) => t(`stage.${stage}`))}
        creditsSpent={reading.creditsSpent}
        stoppedByName={reading.stoppedByName}
      />
      <p className="break-words">{t('run.previousVersion')}</p>
    </div>
  );
}

/** The four rows, and under the deploy row why a deploy that failed did. */
function ChangeStageRows({
  phase,
  reading,
  labelledBy,
}: {
  phase: ChangeRunPhase;
  reading: ChangeRunReadingDto;
  labelledBy: string;
}) {
  const t = useTranslations('apps.change.stage');
  const td = useTranslations('apps.deploy');
  const ts = useTranslations('apps.stopped');
  const cause =
    reading.deploy?.state === 'failed'
      ? directDeployFailureLabel(reading.deploy.failureReason ?? '')
      : null;
  return (
    <ol aria-labelledby={labelledBy} className="flex w-full flex-col">
      {phase.rows.map((row, index) => (
        <StageRow
          key={row.stage}
          id={row.stage}
          label={t(row.stage)}
          mark={row.mark}
          current={row.current}
          last={index === phase.rows.length - 1}
        >
          {row.stage === 'deploy' && cause ? (
            <p data-deploy-cause className="text-xs break-words text-(--el-text-secondary)">
              {ts('reason', { reason: td(cause.labelKey, cause.values) })}
            </p>
          ) : null}
        </StageRow>
      ))}
    </ol>
  );
}

export interface ChangeRunStatusProps {
  projectId: string;
  /** The first build's record, which is what the app's own page is addressed by. */
  buildRecordId: string | null;
  /** The current change's reading as the server rendered it; null when there is none. */
  initial: ChangeRunReadingDto | null;
  /** The job of a change this browser saw start after that render; null when none. */
  startedJobId: string | null;
  canDeploy: boolean;
  /** The app expired, so a run that failed offers nothing. */
  appExpired: boolean;
  /** A retry started a new change, so the conversation's own read is out of date. */
  onStarted: () => void;
  /** A run this page followed ended, so what the conversation may confirm can have changed. */
  onSettled: () => void;
}

export function ChangeRunStatus({
  projectId,
  buildRecordId,
  initial,
  startedJobId,
  canDeploy,
  appExpired,
  onStarted,
  onSettled,
}: ChangeRunStatusProps) {
  const t = useTranslations('apps.change');
  const tp = useTranslations('apps.progress');
  const tc = useTranslations('apps.checkIn');
  const lineId = useId();
  const run = useChangeRunStatus({ initial, startedJobId, onSettled });
  const { reading, phase } = run;
  // A written change reads running until it is online, but its job has ended and takes no stop.
  const stoppable = reading !== null && reading.status !== 'succeeded' ? reading.state : null;
  const stop = useStopBuild({ jobId: run.jobId, state: stoppable, canDeploy });

  if (run.jobId === null) return null;
  if (run.unreadable || (reading !== null && phase.state === 'unreadable')) {
    return (
      <ErrorState
        data-testid="change-run-read-error"
        title={t('run.unreadable')}
        description={t('loadError.body')}
        retry={run.refresh}
        retryLabel={t('loadError.retry')}
        retryPending={run.refreshing}
      />
    );
  }
  // A change this browser just saw start has no reading until its first read answers.
  if (reading === null || phase.state === 'unreadable') return null;

  const stageName = (stage: ChangeRunStage | null) => t(`stage.${stage ?? CHANGE_STAGES[0]}`);
  const at = phase.rows.find((row) => row.current)?.stage ?? null;
  const credits = reading.creditsSpent;
  const line = (() => {
    switch (phase.state) {
      case 'queued':
        return t('run.queued');
      case 'running':
        return t('run.running');
      case 'stalled':
        return t('run.stalled', { stage: stageName(at) });
      case 'live':
        return t('run.live');
      case 'paused':
        return tc('pausedStatus');
      default:
        return null;
    }
  })();

  return (
    <MotirTurn kind="change_run" wide>
      <div
        data-testid="change-run-status"
        data-state={phase.state}
        data-job={reading.jobId}
        className="flex w-full flex-col items-start gap-3"
      >
        {line ? (
          <div className="flex w-full flex-wrap items-start justify-between gap-2">
            <p
              id={lineId}
              className="min-w-0 flex-1 basis-[10rem] leading-6 font-medium break-words"
            >
              {line}
            </p>
            {stop.control}
          </div>
        ) : (
          <p id={lineId} className="sr-only">
            {t('title')}
          </p>
        )}
        {stop.alert}
        <ChangeStageRows phase={phase} reading={reading} labelledBy={lineId} />
        <BuildActivityList reading={reading} />
        {phase.state === 'live' ? (
          <>
            <p className="break-words text-(--el-text-secondary)">
              {credits === null ? t('run.liveBodyNoCredits') : t('run.liveBody', { credits })}
            </p>
            {buildRecordId ? (
              <Link
                href={builtAppPageHref(buildRecordId)}
                className={buttonVariants({ size: 'sm' })}
              >
                {tp('openApp')}
                <ExternalLink aria-hidden className="size-3.5" />
              </Link>
            ) : null}
          </>
        ) : null}
        {phase.state === 'failed' ? (
          <FailedRun
            key={reading.jobId}
            projectId={projectId}
            reading={reading}
            stage={stageName(phase.failingStage)}
            canDeploy={canDeploy}
            appExpired={appExpired}
            onExpired={onSettled}
            onStarted={(jobId) => {
              run.follow(jobId);
              onStarted();
            }}
            onMoved={run.refresh}
          />
        ) : null}
        {phase.state === 'stopped_for_no_credit' ? (
          <StoppedRun reading={reading} stage={stageName(phase.failingStage)} />
        ) : null}
        {phase.state === 'paused' ? (
          <CheckInCallout key={reading.jobId} jobId={reading.jobId} canDeploy={canDeploy} />
        ) : null}
        {phase.state === 'stopped' ? <PersonStoppedRun reading={reading} phase={phase} /> : null}
      </div>
    </MotirTurn>
  );
}
