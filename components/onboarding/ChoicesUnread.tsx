'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/ui/ErrorState';

/** The choices, when whether they may be offered could not be read. The retry reads the
 *  page again, which keeps what the person typed. */
export function ChoicesUnread() {
  const t = useTranslations('onboarding.choice');
  const tr = useTranslations('apps.readError');
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <ErrorState
      title={t('unread')}
      description={tr('body')}
      retry={() => startTransition(() => router.refresh())}
      retryLabel={tr('retry')}
      retryPending={pending}
    />
  );
}
