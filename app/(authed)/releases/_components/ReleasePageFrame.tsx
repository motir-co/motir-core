import { PageSkeleton } from '@/components/ui/PageSkeleton';

// A release's page while it is read (MOTIR-13921), and the rows of its card list while a
// page of them is. Never a `loading.tsx`, because the page decides a not-found.

const Bar = ({ className, width }: { className: string; width?: string }) => (
  <div
    className={`rounded-(--radius-control) bg-(--el-muted) ${className}`}
    style={width ? { width } : undefined}
  />
);

const TITLE_WIDTHS = ['38%', '52%', '30%', '45%'];

export function CardRowsFrame({ rows }: { rows: number }) {
  return (
    <div className="divide-y divide-(--el-border-soft)">
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className="flex items-center gap-2 px-(--spacing-card-padding) py-(--spacing-control-y-8)"
        >
          <Bar className="size-4" />
          <Bar className="h-3 w-16" />
          <Bar className="h-3" width={TITLE_WIDTHS[i % TITLE_WIDTHS.length]} />
        </div>
      ))}
    </div>
  );
}

const CARD =
  'overflow-hidden rounded-(--radius-card) border border-(--el-border) bg-(--el-card) shadow-(--shadow-card)';

export function ReleasePageFrame() {
  return (
    <PageSkeleton header={false}>
      <div data-testid="release-frame" className="flex flex-col gap-6">
        <div className="flex flex-col gap-3">
          <Bar className="h-7 w-28" />
          <Bar className="h-3.5 w-44" />
          <Bar className="h-3.5 w-1/2" />
        </div>
        <div className={`grid gap-5 p-(--spacing-card-padding-16) md:grid-cols-2 md:gap-8 ${CARD}`}>
          {[0, 1].map((i) => (
            <div key={i} className="flex flex-col gap-2.5">
              <Bar className="h-3.5 w-32" />
              <Bar className="h-2 w-full" />
            </div>
          ))}
        </div>
        <div className={CARD}>
          <CardRowsFrame rows={6} />
        </div>
      </div>
    </PageSkeleton>
  );
}
