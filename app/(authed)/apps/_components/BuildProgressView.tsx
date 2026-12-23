'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { buttonVariants } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { AppsReadError } from './AppsReadError';
import { BuildElapsedTime } from './BuildElapsedTime';
import { BuildPageLayout } from './BuildPageLayout';
import { BuildStageList } from './BuildStageList';
import { BuildStoppedStates, stoppedStateOf } from './BuildStoppedStates';
import { useGenerationProgress } from './useGenerationProgress';

// THE LIVE PROGRESS VIEW (Story MOTIR-8364 · MOTIR-13277, design MOTIR-8369). It shows ONE
// JOB: nothing here knows a first build from a later one, and every stage comes from the
// reading the server rendered or the poll fetched, never from this browser's memory.
//
// The state region is one of: starting, the current stage, ready, or a stopped state.

/** What the build is doing now, announced politely when it changes. */
function BuildHeadline({ reading }: { reading: GenerationJobProgressDto | null }) {
  const t = useTranslations('apps.progress');
  const stage = reading?.currentStage ?? null;
  const done = reading?.state === 'succeeded';
  const text = done ? t('completed') : stage ? t(`stage.${stage}`) : t('starting');
  return (
    <div role="status">
      <h1 className="font-serif text-2xl break-words text-(--el-text)">{text}</h1>
    </div>
  );
}

function BuildState({
  reading,
  buildRecordId,
}: {
  reading: GenerationJobProgressDto | null;
  buildRecordId: string | null;
}) {
  const t = useTranslations('apps.progress');
  const appBuildId = reading?.state === 'succeeded' ? buildRecordId : null;
  return (
    <Card className="shadow-(--shadow-card)">
      <div className="flex flex-col items-start gap-4">
        <BuildHeadline reading={reading} />
        {appBuildId ? (
          <Link href={builtAppPageHref(appBuildId)} className={buttonVariants()}>
            {t('openApp')}
          </Link>
        ) : null}
      </div>
    </Card>
  );
}

export interface BuildProgressViewProps {
  /** The build this page is about; null before the launch has recorded one. */
  buildRecordId: string | null;
  /** The job to show; null before the launch has named one. */
  jobId: string | null;
  outcome: BuildRecordDTO['outcome'] | null;
  failureMessage: string | null;
  /** The job's reading as the server rendered it. */
  initialReading: GenerationJobProgressDto | null;
}

export function BuildProgressView({
  buildRecordId,
  jobId,
  outcome,
  failureMessage,
  initialReading,
}: BuildProgressViewProps) {
  const launchFailed = outcome === 'failed';
  const { reading, unreadable } = useGenerationProgress({
    jobId,
    initial: initialReading,
    launchFailed,
  });
  if (unreadable) return <AppsReadError />;

  const stopped = stoppedStateOf(reading, outcome);
  return (
    <BuildPageLayout
      stages={
        <div className="flex flex-col gap-5">
          {reading ? (
            <BuildElapsedTime startedAt={reading.startedAt} endedAt={reading.endedAt} />
          ) : null}
          <BuildStageList reading={reading} />
        </div>
      }
      state={
        stopped ? (
          <BuildStoppedStates
            state={stopped}
            reading={reading}
            launchFailureMessage={failureMessage}
          />
        ) : (
          <BuildState reading={reading} buildRecordId={buildRecordId} />
        )
      }
    />
  );
}
