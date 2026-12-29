import { useTranslations } from 'next-intl';
import type { BuildProgressState, GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { GENERATION_STAGES, type GenerationStage } from '@/lib/hosting/generationStageEvents';
import type { BuildPhase } from './buildPhase';
import { StageRow, type StageMark } from './StageRow';

/** How the stage a job last reached is marked. A stalled job may still report. */
const CURRENT_MARK: Record<BuildProgressState, StageMark> = {
  queued: 'inProgress',
  running: 'inProgress',
  stalled: 'inProgress',
  succeeded: 'done',
  failed: 'failed',
  stopped_for_no_credit: 'stopped',
  stopped: 'stopped',
  paused: 'inProgress',
};

function markOf(stage: GenerationStage, reading: GenerationJobProgressDto | null): StageMark {
  if (!reading) return 'waiting';
  // A finished build finished every stage, one it never reported included.
  if (reading.state === 'succeeded') return 'done';
  if (stage === reading.currentStage) return CURRENT_MARK[reading.state];
  return reading.events.some((event) => event.stage === stage) ? 'done' : 'waiting';
}

/** The deploy is not one of the job's stages, so its row is marked from the page's phase. */
const DEPLOY_MARK: Record<Exclude<BuildPhase, 'unreadable'>, StageMark> = {
  building: 'waiting',
  going_online: 'inProgress',
  online: 'done',
  failed: 'failed',
  not_deployed: 'failed',
};

/** The job's five stages in the order a build reaches them, marked from the stored events,
 *  then putting the app online, which nobody presses. */
export function BuildStageList({
  reading,
  phase,
  address,
}: {
  reading: GenerationJobProgressDto | null;
  phase: Exclude<BuildPhase, 'unreadable'>;
  /** Where the app runs; shown once the deploy is done. */
  address: string | null;
}) {
  const t = useTranslations('apps.progress');
  const td = useTranslations('apps.deploy');
  return (
    <ol aria-label={t('stagesLabel')} className="flex flex-col">
      {GENERATION_STAGES.map((stage) => (
        <StageRow
          key={stage}
          id={stage}
          label={t(`stage.${stage}`)}
          mark={markOf(stage, reading)}
          current={reading?.currentStage === stage && reading.state !== 'succeeded'}
        />
      ))}
      <StageRow
        id="deploy"
        label={td('stage')}
        mark={DEPLOY_MARK[phase]}
        current={phase === 'going_online'}
        last
      >
        {phase === 'online' && address ? (
          <p className="font-mono text-xs break-all text-(--el-text-secondary)">{address}</p>
        ) : null}
      </StageRow>
    </ol>
  );
}
