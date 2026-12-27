import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import type { ChangeHistoryPageDTO } from '@/lib/dto/directChange';
import { directChangeService } from '@/lib/services/directChangeService';
import { BuildHistoryFrame } from './BuildHistoryFrame';
import { BuildHistoryReadError } from './BuildHistoryReadError';
import { ChangeHistoryList } from './ChangeHistoryList';

/** Where Back to Build leads: the project's build page. */
export const BUILD_PAGE_HREF = '/apps';

/**
 * The streamed half: the first page of the history, read once. A read that fails is said
 * as that and is never drawn as an empty history. The read, its page size and its cursor
 * are `listChangeHistory`'s; nothing here re-reads or re-orders them.
 */
export async function BuildHistory({
  projectId,
  workspaceId,
}: {
  projectId: string;
  workspaceId: string;
}) {
  const t = await getTranslations('apps.history');
  let first: ChangeHistoryPageDTO | null;
  try {
    first = await directChangeService.listChangeHistory(projectId, { workspaceId });
  } catch (error) {
    console.error('[build-history] the history read failed', { projectId, detail: String(error) });
    first = null;
  }
  if (!first) return <BuildHistoryReadError />;
  return (
    <BuildHistoryFrame
      header={
        <>
          <p className="text-xs text-(--el-text-secondary)">{t('breadcrumb')}</p>
          <h1 className="font-serif text-2xl font-semibold break-words text-(--el-text)">
            {t('title')}
          </h1>
          <p className="text-sm text-(--el-text-secondary)">{t('description')}</p>
          <Link
            href={BUILD_PAGE_HREF}
            className="rounded-(--radius-control) text-sm font-medium text-(--el-link) underline underline-offset-2 hover:text-(--el-link-pressed) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
          >
            {t('backToBuild')}
          </Link>
        </>
      }
    >
      <ChangeHistoryList first={first} />
    </BuildHistoryFrame>
  );
}
