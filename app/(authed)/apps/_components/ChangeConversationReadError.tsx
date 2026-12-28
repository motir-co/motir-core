'use client';

import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/ui/ErrorState';

/** The thread could not be read: said as that, with a retry that reads the thread again
 *  where the page stands. Never the empty conversation. */
export function ChangeConversationReadError({
  retry,
  pending,
}: {
  retry: () => void;
  pending: boolean;
}) {
  const t = useTranslations('apps.change.loadError');
  return (
    <ErrorState
      data-testid="change-conversation-read-error"
      title={t('title')}
      description={t('body')}
      retry={retry}
      retryLabel={t('retry')}
      retryPending={pending}
    />
  );
}
