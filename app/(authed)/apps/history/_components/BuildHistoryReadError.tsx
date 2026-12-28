'use client';

import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/ui/ErrorState';
import { useServerRetry } from '../../_components/useServerRetry';

/** The history could not be read: said as that, with a retry that reads the page again.
 *  Never the empty list. */
export function BuildHistoryReadError() {
  const t = useTranslations('apps.history.loadError');
  const { pending, retry } = useServerRetry();
  return (
    <ErrorState
      data-testid="build-history-read-error"
      title={t('title')}
      description={t('body')}
      retry={retry}
      retryLabel={t('retry')}
      retryPending={pending}
    />
  );
}
