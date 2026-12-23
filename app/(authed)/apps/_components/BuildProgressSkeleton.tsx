import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { Card } from '@/components/ui/Card';
import { BuildPageLayout } from './BuildPageLayout';

const BLOCK = 'rounded-(--radius-control) bg-(--el-muted)';

/** The page's own read in flight: the page's shape, a title block and five stage rows. It
 *  says nothing in words, because the catalogue has none for it, and nothing in it moves. */
export function BuildProgressSkeleton() {
  return (
    <BuildPageLayout
      busy
      stages={
        <div className="flex flex-col gap-5" data-testid="build-page-loading">
          {GENERATION_STAGES.map((stage) => (
            <div key={stage} data-skeleton-row className="flex items-center gap-3">
              <span className="size-6 shrink-0 rounded-full bg-(--el-muted)" />
              <span className={`h-4 flex-1 ${BLOCK}`} />
            </div>
          ))}
        </div>
      }
      state={
        <Card className="shadow-(--shadow-card)">
          <div data-skeleton-title className={`h-6 w-3/4 ${BLOCK}`} />
        </Card>
      }
    />
  );
}
