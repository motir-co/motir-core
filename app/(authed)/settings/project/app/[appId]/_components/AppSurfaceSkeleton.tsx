'use client';

import { useTranslations } from 'next-intl';
import { Card } from '@/components/ui/Card';

// The app's own surface's LOADING state (Story MOTIR-13134 · MOTIR-13452, design
// MOTIR-13133 Panel 8): the in-page `<Suspense>` fallback, streamed only after the page
// settled the status. Static blocks for the name, the credit block and the place, with a
// status line. Nothing pulses or spins, so reduced motion needs no special case.

const BLOCK = 'block bg-(--el-muted)';

export function AppSurfaceSkeleton() {
  const t = useTranslations('settings.appSurface');
  return (
    <div aria-busy="true" className="flex flex-col gap-6" data-testid="app-surface-loading">
      <span
        aria-hidden
        className={`${BLOCK} h-(--height-control-32) w-56 rounded-(--radius-control)`}
      />
      <Card>
        <div aria-hidden className="flex flex-col gap-2">
          <span className={`${BLOCK} h-4 w-32 rounded-(--radius-control)`} />
          <span className={`${BLOCK} h-2 w-full rounded-(--radius-badge)`} />
        </div>
      </Card>
      <p role="status" className="font-sans text-sm text-(--el-text-secondary)">
        {t('loading')}
      </p>
      <div
        aria-hidden
        className="min-h-28 rounded-(--radius-card) border border-(--el-border-soft) bg-(--el-surface-soft) p-(--spacing-card-padding-12)"
      >
        <span className={`${BLOCK} h-4 w-1/3 rounded-(--radius-control)`} />
      </div>
    </div>
  );
}
