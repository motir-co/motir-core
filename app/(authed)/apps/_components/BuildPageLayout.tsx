import type { ReactNode } from 'react';

// The build page's frame (design/build-directly § 4 and § 19): a full-width header, the
// PREVIEW filling the left, and a side rail with the time and the stages. No card, radius
// or shadow around a region. In one column the preview comes first and the rail under it.
//
// ⚠️ IT TAKES BACK THE SHELL'S PAGE PADDING, so the regions reach the edges. The bottom
// clearance the shell reserves for its floating button goes into the rail instead, which is
// what sits under that button.

export function BuildPageLayout({
  header,
  notices,
  preview,
  rail,
  busy = false,
}: {
  header: ReactNode;
  /** What stands above the preview: a stop, or a deploy that failed. */
  notices?: ReactNode;
  preview: ReactNode;
  rail: ReactNode;
  busy?: boolean;
}) {
  return (
    <div
      data-testid="build-page"
      aria-busy={busy || undefined}
      className="-mx-4 -mt-6 -mb-(--shell-bottom-clearance) flex min-h-[calc(100dvh-3.5rem)] flex-col bg-(--el-page-bg) sm:-mx-6 lg:-mx-8"
    >
      <header className="flex flex-col gap-1 border-b border-(--el-border) px-4 py-3 sm:px-6">
        {header}
      </header>
      <div className="flex flex-1 flex-col lg:flex-row">
        <div className="flex min-w-0 flex-1 flex-col">
          {notices ? (
            <div className="flex flex-col gap-3 border-b border-(--el-border) px-4 py-4 sm:px-6">
              {notices}
            </div>
          ) : null}
          {preview}
        </div>
        <aside className="shrink-0 border-t border-(--el-border) pb-(--shell-bottom-clearance) lg:w-[26rem] lg:border-t-0 lg:border-l">
          <div className="flex flex-col gap-5 p-4">{rail}</div>
        </aside>
      </div>
    </div>
  );
}
