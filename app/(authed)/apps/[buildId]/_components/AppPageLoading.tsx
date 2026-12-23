import { useTranslations } from 'next-intl';
import { AppFrameCard, AppFramePlaceholder } from './AppFrameCard';

/** The page's own read in flight: the frame's shape, before the app's address is known. */
export function AppPageLoading() {
  const t = useTranslations('apps.appPage');
  return (
    <AppFrameCard label={t('frameRegionName')} busy>
      <AppFramePlaceholder status={t('openingPending')} />
    </AppFrameCard>
  );
}
