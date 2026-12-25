'use client';

import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/ui/ErrorState';
import { AppFrameCard, AppFrameState } from './AppFrameCard';
import { useServerRetry } from '../../_components/useServerRetry';

/** A build whose app has no address yet: unreachable, with a retry that reads the page again. */
export function AppWithoutAddress({ edgeToEdge }: { edgeToEdge?: boolean }) {
  const t = useTranslations('apps.appPage');
  const { pending, retry } = useServerRetry();
  return (
    <AppFrameCard label={t('frameRegionName')} edgeToEdge={edgeToEdge}>
      <AppFrameState>
        <ErrorState
          title={t('unreachable')}
          description={t('unreachableBodyNoAddress')}
          retry={retry}
          retryLabel={t('retry')}
          retryPending={pending}
        />
      </AppFrameState>
    </AppFrameCard>
  );
}
