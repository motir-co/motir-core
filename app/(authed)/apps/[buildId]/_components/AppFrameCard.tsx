import type { ReactNode } from 'react';
import { cn } from '@/lib/utils/cn';

// The parts every state of the built app's page shares (design MOTIR-13133 §16.5): the
// browser-style card, its bar, and the static placeholder blocks. Nothing here animates.

const PAGE_CARD =
  'min-h-[80dvh] w-full overflow-hidden rounded-(--radius-card) border border-(--el-border) bg-(--el-card) shadow-(--shadow-card)';

/** The app frame: a labelled region that fills the page, with `bar` above its content. As
 *  one region of a larger page it runs edge to edge, with no card around it. */
export function AppFrameCard({
  label,
  bar,
  busy,
  edgeToEdge = false,
  children,
}: {
  label?: string;
  bar?: ReactNode;
  busy?: boolean;
  edgeToEdge?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={label}
      aria-busy={busy}
      className={cn(
        'flex min-w-0 flex-col',
        edgeToEdge ? 'min-h-[26rem] flex-1 bg-(--el-surface)' : PAGE_CARD,
      )}
    >
      {bar ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--el-border-soft) bg-(--el-surface-soft) px-(--spacing-card-padding-12) py-(--spacing-control-y-8)">
          {bar}
        </div>
      ) : null}
      {children}
    </section>
  );
}

const BLOCK = 'rounded-(--radius-control) border border-(--el-border-soft) bg-(--el-card)';

/** The opening line over the placeholder blocks of an app that is not showing yet. */
export function AppFramePlaceholder({ status }: { status: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col gap-3 bg-(--el-surface) p-(--spacing-card-padding)">
      <p role="status" className="flex items-center gap-2 text-sm text-(--el-text)">
        {status}
      </p>
      <div aria-hidden="true" className="flex flex-col gap-3">
        <div className={cn(BLOCK, 'h-8 w-1/3')} />
        <div className="grid grid-cols-3 gap-4">
          <div className={cn(BLOCK, 'h-24')} />
          <div className={cn(BLOCK, 'h-24')} />
          <div className={cn(BLOCK, 'h-24')} />
        </div>
        <div className={cn(BLOCK, 'h-10 w-full')} />
        <div className={cn(BLOCK, 'h-10 w-full')} />
        <div className={cn(BLOCK, 'h-10 w-full')} />
      </div>
    </div>
  );
}

/** Centres a state inside the frame. */
export function AppFrameState({ children }: { children: ReactNode }) {
  return <div className="m-auto w-full max-w-[32rem] p-(--spacing-card-padding)">{children}</div>;
}
