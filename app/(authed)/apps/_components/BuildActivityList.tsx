import { useId } from 'react';
import { useTranslations } from 'next-intl';
import { Pill } from '@/components/ui/Pill';
import type { StageEventStage } from '@/lib/hosting/changeStageEvents';

// THE ACTIVITY LIST (Story MOTIR-13273 · MOTIR-13751; design/build-directly § 4): what a run
// has written so far, newest first, for a first build and a change alike. It draws the stored
// stage events and claims nothing before the first of them. Each line is the catalogue's own
// sentence for the event's stage; the English sentence stored with the event is never shown.

/** What the list takes from either reading. */
export interface ActivityReading {
  events: readonly { sequenceNumber: number; stage: StageEventStage }[];
  endedAt: string | null;
  state: string;
}

/** The reported stages, newest first. One a resumed run reported again keeps one line. */
export function activityStagesOf(events: ActivityReading['events']): StageEventStage[] {
  const newestFirst = [...events].sort((a, b) => b.sequenceNumber - a.sequenceNumber);
  return [...new Set(newestFirst.map((event) => event.stage))];
}

export function BuildActivityList({ reading }: { reading: ActivityReading }) {
  const t = useTranslations('apps.activity');
  const labelId = useId();
  const stages = activityStagesOf(reading.events);
  if (stages.length === 0) return null;
  // A paused run has no end time either, and the stage it paused at has not begun.
  const working = reading.endedAt === null && reading.state !== 'paused';
  return (
    <div className="flex w-full flex-col gap-2 border-t border-(--el-border) pt-4">
      <p id={labelId} className="text-xs text-(--el-text-secondary)">
        {t('label')}
      </p>
      <ul aria-labelledby={labelId} className="flex flex-col gap-2 text-sm">
        {stages.map((stage, index) => {
          const now = working && index === 0;
          return (
            <li
              key={stage}
              data-activity={stage}
              data-now={now || undefined}
              className="flex items-start gap-2 text-(--el-text-secondary)"
            >
              {now ? <Pill tone="neutral">{t('now')}</Pill> : null}
              <span
                className={`min-w-0 flex-1 leading-6 break-words ${now ? 'font-medium text-(--el-text)' : ''}`}
              >
                {t(`stage.${stage}`)}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
