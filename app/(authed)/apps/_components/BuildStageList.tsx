import { Check, Pause, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { BuildProgressState, GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { GENERATION_STAGES, type GenerationStage } from '@/lib/hosting/generationStageEvents';

type StageMark = 'done' | 'inProgress' | 'waiting' | 'failed' | 'stopped';

/** How the stage a job last reached is marked. A stalled job may still report. */
const CURRENT_MARK: Record<BuildProgressState, StageMark> = {
  queued: 'inProgress',
  running: 'inProgress',
  stalled: 'inProgress',
  succeeded: 'done',
  failed: 'failed',
  stopped_for_no_credit: 'stopped',
};

function markOf(stage: GenerationStage, reading: GenerationJobProgressDto | null): StageMark {
  if (!reading) return 'waiting';
  // A finished build finished every stage, one it never reported included.
  if (reading.state === 'succeeded') return 'done';
  if (stage === reading.currentStage) return CURRENT_MARK[reading.state];
  return reading.events.some((event) => event.stage === stage) ? 'done' : 'waiting';
}

const DISC = 'grid size-6 shrink-0 place-items-center rounded-full text-(--el-text-strong)';

/** State by shape, by words and by colour: a check, a ring with a dot, an empty ring. */
function StageMarker({ mark, label }: { mark: StageMark; label: string }) {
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

/** The five stages in the order a build reaches them, marked from the stored events. */
export function BuildStageList({ reading }: { reading: GenerationJobProgressDto | null }) {
  const t = useTranslations('apps.progress');
  const lastIndex = GENERATION_STAGES.length - 1;
  return (
    <ol aria-label={t('stagesLabel')} className="flex flex-col">
      {GENERATION_STAGES.map((stage, index) => {
        const mark = markOf(stage, reading);
        const isCurrent = reading?.currentStage === stage && reading.state !== 'succeeded';
        return (
          <li
            key={stage}
            data-stage={stage}
            data-mark={mark}
            aria-current={isCurrent ? 'step' : undefined}
            className="flex gap-3"
          >
            <div className="flex flex-col items-center">
              <StageMarker mark={mark} label={t(`marker.${mark}`)} />
              {index < lastIndex ? (
                <span aria-hidden className="my-1 w-px flex-1 bg-(--el-border)" />
              ) : null}
            </div>
            <div className={`min-w-0 flex-1 ${index < lastIndex ? 'pb-5' : ''}`}>
              <p
                className={`text-sm leading-6 break-words ${
                  mark === 'waiting' ? 'text-(--el-text-secondary)' : 'font-medium text-(--el-text)'
                }`}
              >
                {t(`stage.${stage}`)}
              </p>
              {isCurrent && mark === 'inProgress' ? (
                <p className="text-xs text-(--el-text-secondary)">{t('current')}</p>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
