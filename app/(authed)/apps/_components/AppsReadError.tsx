'use client';

import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/ui/ErrorState';
import { useServerRetry } from './useServerRetry';

/** A read behind `/apps` failed: said as that, with a retry that reads the page again. */
export function AppsReadError() {
  const t = useTranslations('apps.readError');
  const { pending, retry } = useServerRetry();
  return (
    <ErrorState
      data-testid="apps-read-error"
      title={t('title')}
      description={t('body')}
      retry={retry}
      retryLabel={t('retry')}
      retryPending={pending}
    />
  );
}
