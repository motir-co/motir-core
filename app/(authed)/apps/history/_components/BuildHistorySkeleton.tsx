import { getTranslations } from 'next-intl/server';
import { BuildHistoryFrame } from './BuildHistoryFrame';

const BLOCK = 'rounded-(--radius-control) bg-(--el-muted)';
const ROWS = [0, 1, 2, 3];

/** The first page is being read: the page's shape in still blocks, and one line saying so.
 *  Nothing in it moves, and it is never the empty list. */
export async function BuildHistorySkeleton() {
  const t = await getTranslations('apps.history');
  return (
    <BuildHistoryFrame
      busy
      header={
        <>
          <div aria-hidden className={`h-3 w-32 ${BLOCK}`} />
          <div aria-hidden data-skeleton-title className={`h-7 w-56 ${BLOCK}`} />
          <div aria-hidden className={`h-4 w-80 max-w-full ${BLOCK}`} />
          <div aria-hidden className={`h-4 w-24 ${BLOCK}`} />
        </>
      }
    >
      <div role="status" data-testid="build-history-loading" className="flex flex-col">
        <span className="sr-only">{t('loading')}</span>
        {ROWS.map((row) => (
          <div
            key={row}
            aria-hidden
            data-skeleton-row
            className="flex items-center gap-3 border-b border-(--el-border-soft) py-4"
          >
            <span className={`h-4 flex-1 ${BLOCK}`} />
            <span className={`h-4 w-20 ${BLOCK}`} />
          </div>
        ))}
      </div>
    </BuildHistoryFrame>
  );
}
