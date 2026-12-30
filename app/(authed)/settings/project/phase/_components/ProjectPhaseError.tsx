'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/ui/ErrorState';

// The Phase room's failed read (Story MOTIR-7137 · MOTIR-13810). Try again re-renders
// the server section, which reads the phase again, as the Production room's does.

export function ProjectPhaseError() {
  const t = useTranslations('settings.phase');
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <ErrorState
      data-testid="project-phase-load-error"
      title={t('loadFailed')}
      retry={() => startTransition(() => router.refresh())}
      retryLabel={t('retry')}
      retryPending={pending}
    />
  );
}
