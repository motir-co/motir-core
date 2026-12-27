import { Clock } from 'lucide-react';
import { useTranslations } from 'next-intl';

/**
 * In the composer's place once the app has expired: the thread stays readable and nothing can
 * be asked. It says what the app's own surface says, in the same words.
 */
export function ChangeExpiredNotice() {
  const t = useTranslations('expiredApp');
  const ts = useTranslations('settings.appSurface.expired');
  return (
    <div
      data-testid="change-app-expired"
      className="flex items-start gap-2 text-sm break-words text-(--el-text-secondary)"
    >
      <Clock aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="font-medium text-(--el-text)">{t('heading')}</p>
        <p>{ts('noWayBack')}</p>
      </div>
    </div>
  );
}
