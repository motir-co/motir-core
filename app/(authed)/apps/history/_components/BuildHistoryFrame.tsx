import type { ReactNode } from 'react';

/** The page's column: what stands above the list, then the list. Shared by the page and
 *  its loading state so the two cannot drift apart. No card, radius or shadow. */
export function BuildHistoryFrame({
  header,
  children,
  busy = false,
}: {
  header: ReactNode;
  children: ReactNode;
  busy?: boolean;
}) {
  return (
    <div
      data-testid="build-history-page"
      aria-busy={busy || undefined}
      className="flex w-full flex-col gap-6"
    >
      <header className="flex flex-col items-start gap-2">{header}</header>
      {children}
    </div>
  );
}
