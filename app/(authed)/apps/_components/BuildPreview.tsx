import { useTranslations } from 'next-intl';
import { AppFrame } from '../[buildId]/_components/AppFrame';
import { AppWithoutAddress } from '../[buildId]/_components/AppWithoutAddress';
import type { RunningApp } from './buildPhase';

/** Why there is nothing to preview yet: it is on its way, or it is not. */
export type PreviewWaiting = 'expected' | 'notOnline';

/** The app itself, at its own address, or one line saying why it is not here. Keyed on the
 *  live release, so a new version is opened rather than the old one left standing. */
export function BuildPreview({
  running,
  waiting,
}: {
  running: RunningApp | null;
  waiting: PreviewWaiting;
}) {
  const t = useTranslations('apps.deploy.preview');
  const tp = useTranslations('apps.appPage');
  if (running?.address) {
    return <AppFrame key={running.releaseId} address={running.address} edgeToEdge />;
  }
  if (running) return <AppWithoutAddress edgeToEdge />;
  return (
    <section
      aria-label={tp('frameRegionName')}
      className="flex min-h-[26rem] min-w-0 flex-1 flex-col bg-(--el-surface)"
    >
      <p
        role={waiting === 'expected' ? 'status' : undefined}
        className="m-auto w-full max-w-[32rem] p-(--spacing-card-padding) text-center text-sm text-(--el-text-secondary)"
      >
        {t(waiting)}
      </p>
    </section>
  );
}
