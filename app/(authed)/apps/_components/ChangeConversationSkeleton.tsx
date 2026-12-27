'use client';

import { useTranslations } from 'next-intl';

const BLOCK = 'rounded-(--radius-control) bg-(--el-muted)';

/** The thread read is out: the conversation's shape and one line saying so. Nothing in it
 *  moves, so it is the same for a person who asked for less motion. */
export function ChangeConversationSkeleton() {
  const t = useTranslations('apps.change');
  return (
    <div role="status" data-testid="change-conversation-loading" className="flex flex-col gap-3">
      <span className="sr-only">{t('loading')}</span>
      <div aria-hidden className={`h-9 w-3/4 ${BLOCK}`} />
      <div aria-hidden className={`h-9 w-1/2 self-end ${BLOCK}`} />
      <div aria-hidden className={`h-20 w-full ${BLOCK}`} />
    </div>
  );
}
