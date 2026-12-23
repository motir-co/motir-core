import type { ReactNode } from 'react';
import { Card } from '@/components/ui/Card';

/** The build page's frame: what the build says now, beside its stages; one column when narrow.
 *  The stages come first in the document, and so sit above the state in one column. */
export function BuildPageLayout({
  stages,
  state,
  busy = false,
}: {
  stages: ReactNode;
  state: ReactNode;
  busy?: boolean;
}) {
  return (
    <div
      data-testid="build-page"
      aria-busy={busy || undefined}
      className="mx-auto grid w-full max-w-[64rem] grid-cols-1 items-start gap-4 lg:grid-cols-2"
    >
      <Card className="min-w-0 shadow-(--shadow-card)">{stages}</Card>
      <div className="flex min-w-0 flex-col gap-4">{state}</div>
    </div>
  );
}
