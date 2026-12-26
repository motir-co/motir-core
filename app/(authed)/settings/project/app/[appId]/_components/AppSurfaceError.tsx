'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/ui/ErrorState';
import { AppSurfaceName } from './AppSurface';

// The app's own surface's READ ERROR (Story MOTIR-13134 · MOTIR-13452, design MOTIR-13133
// Panel 9): the read failed, so the error replaces the header card and the place, and
// nothing stale is shown. The app's name is kept as the heading when the page resolved it
// before the read. Try again re-renders the server section, which reads the surface
// again, with no page reload. It is never the not-found state.
export function AppSurfaceError({ name }: { name?: string | null }) {
  const t = useTranslations('settings.appSurface.readError');
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <div className="flex flex-col gap-6" data-testid="app-surface-read-error">
      {name ? <AppSurfaceName name={name} /> : null}
      <ErrorState
        title={t('title')}
        description={t('body')}
        retry={() => startTransition(() => router.refresh())}
        retryLabel={t('retry')}
        retryPending={pending}
      />
    </div>
  );
}
