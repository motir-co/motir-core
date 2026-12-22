import { getTranslations } from 'next-intl/server';

/**
 * The alarms page's loading state (design MOTIR-13114, panel 8): the header is
 * already on screen, and two pulsing row blocks stand for the list. A boundary
 * placed AFTER the page's own gate, so the status is settled before it renders.
 */
export async function AlarmsSkeleton() {
  const t = await getTranslations('platformAdmin.alarms');
  return (
    <div aria-busy className="flex flex-col gap-3">
      <span role="status" className="sr-only">
        {t('loading')}
      </span>
      {[0, 1].map((i) => (
        <div
          key={i}
          aria-hidden
          className="h-28 rounded-(--radius-card) border border-(--el-border) bg-(--el-surface) motion-safe:animate-pulse"
        />
      ))}
    </div>
  );
}
