import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { BuildPageLayout } from './BuildPageLayout';

const BLOCK = 'rounded-(--radius-control) bg-(--el-muted)';

/** The page's own read in flight: the page's shape, a title block, an empty preview and a
 *  row for each stage and the deploy. It says nothing in words, because the catalogue has
 *  none for it, and nothing in it moves. */
export function BuildProgressSkeleton() {
  return (
    <BuildPageLayout
      busy
      header={
        <>
          <div className={`h-3 w-24 ${BLOCK}`} />
          <div data-skeleton-title className={`h-6 w-3/4 max-w-[24rem] ${BLOCK}`} />
          <div className={`h-4 w-2/3 max-w-[32rem] ${BLOCK}`} />
        </>
      }
      preview={<div className="min-h-[26rem] flex-1 bg-(--el-surface)" />}
      rail={
        <div className="flex flex-col gap-5" data-testid="build-page-loading">
          {[...GENERATION_STAGES, 'deploy'].map((stage) => (
            <div key={stage} data-skeleton-row className="flex items-center gap-3">
              <span className="size-6 shrink-0 rounded-full bg-(--el-muted)" />
              <span className={`h-4 flex-1 ${BLOCK}`} />
            </div>
          ))}
        </div>
      }
    />
  );
}
