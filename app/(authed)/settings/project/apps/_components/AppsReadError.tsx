'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/ui/ErrorState';

// The Apps read error state (Story MOTIR-13080 · MOTIR-13361, design MOTIR-13079
// panel 9): the read failed, so the error stands where the list would and never
// reads as "no apps". Try again re-renders the server section, which reads the
// first page again, without a page reload.

export function AppsReadError() {
  const t = useTranslations('settings.apps');
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <ErrorState
      data-testid="apps-read-error"
      title={t('error.title')}
      description={t('error.body')}
      retry={() => startTransition(() => router.refresh())}
      retryLabel={t('error.retry')}
      retryPending={pending}
    />
  );
}
