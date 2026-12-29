import type { ReactNode, Ref } from 'react';
import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { buttonVariants } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import type { GenerationStage } from '@/lib/hosting/generationStageEvents';
import type { BuildPhase } from './buildPhase';

type HeadedPhase = Exclude<BuildPhase, 'unreadable'>;

/** What the build is doing now, in words. */
function useHeading(phase: HeadedPhase, stage: GenerationStage | null): string {
  const t = useTranslations('apps.deploy.heading');
  const tp = useTranslations('apps.progress');
  switch (phase) {
    case 'building':
      return stage ? tp(`stage.${stage}`) : tp('starting');
    case 'going_online':
      return t('goingOnline');
    case 'online':
      return t('online');
    case 'failed':
    case 'not_deployed':
      return t('failed');
  }
}

function PhasePill({ phase }: { phase: HeadedPhase }) {
  const t = useTranslations('apps.deploy');
  const tp = useTranslations('apps.progress.marker');
  if (phase === 'online') return <Pill severity="success">{t('ready')}</Pill>;
  if (phase === 'failed' || phase === 'not_deployed') {
    return <Pill severity="danger">{tp('failed')}</Pill>;
  }
  return <Pill status="in-progress">{tp('inProgress')}</Pill>;
}

/**
 * The page's header. A stopped build passes no phase, because its own notice carries the
 * heading. The heading takes focus when a press moved the deploy and took its control away.
 */
export function BuildHeader({
  phase,
  stage,
  idea,
  appHref,
  action = null,
  actionAlert = null,
  headingRef,
}: {
  phase: HeadedPhase | null;
  stage: GenerationStage | null;
  /** The idea the app was built from; null when it cannot be read back. */
  idea: string | null;
  /** The running app's page; null while no version of it runs. */
  appHref: string | null;
  /** What a person can do to the running build, at the trailing edge. */
  action?: ReactNode;
  /** Said under it when that did not go through. */
  actionAlert?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const t = useTranslations('apps.deploy');
  const tp = useTranslations('apps.progress');
  const heading = useHeading(phase ?? 'building', stage);
  return (
    <>
      <p className="text-xs text-(--el-text-secondary)">{t('trail')}</p>
      {phase || appHref || action ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {phase ? (
            <div role="status" className="min-w-0">
              <h1
                ref={headingRef}
                tabIndex={-1}
                className="font-serif text-2xl font-semibold break-words text-(--el-text) focus:outline-none"
              >
                {heading}
              </h1>
            </div>
          ) : null}
          <span className={`flex items-center gap-2 ${phase ? '' : 'ml-auto'}`}>
            {phase ? <PhasePill phase={phase} /> : null}
            {action}
            {appHref ? (
              <Link href={appHref} className={buttonVariants({ size: 'sm' })}>
                {tp('openApp')}
                <ExternalLink aria-hidden className="size-3.5" />
              </Link>
            ) : null}
          </span>
        </div>
      ) : null}
      {actionAlert}
      {idea ? (
        <p className="text-sm break-words text-(--el-text-secondary)">{t('idea', { idea })}</p>
      ) : null}
    </>
  );
}
