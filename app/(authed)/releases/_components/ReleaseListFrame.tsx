import { PageSkeleton } from '@/components/ui/PageSkeleton';

// The release list's pending frame (Story MOTIR-7138 · MOTIR-13855): three rows in the
// list's own columns, under the page's real header. Never a `loading.tsx`, because the
// page decides a not-found.

const DESCRIPTION_WIDTHS = ['w-3/4', 'w-1/2', 'w-2/3'];

export function ReleaseListFrame() {
  return (
    <PageSkeleton header={false}>
      <div
        data-testid="releases-frame"
        className="divide-y divide-(--el-border-soft) overflow-hidden rounded-(--radius-card) border border-(--el-border) bg-(--el-card)"
      >
        {DESCRIPTION_WIDTHS.map((width) => (
          <div
            key={width}
            className="flex flex-col gap-3 px-(--spacing-card-padding) py-(--spacing-card-padding-16) md:grid md:grid-cols-[11rem_9rem_minmax(0,1fr)] md:gap-x-8"
          >
            <div className="h-3 w-16 rounded-(--radius-control) bg-(--el-muted)" />
            <div className="h-3 w-24 rounded-(--radius-control) bg-(--el-muted)" />
            <div className={`h-3 ${width} rounded-(--radius-control) bg-(--el-muted)`} />
          </div>
        ))}
      </div>
    </PageSkeleton>
  );
}
