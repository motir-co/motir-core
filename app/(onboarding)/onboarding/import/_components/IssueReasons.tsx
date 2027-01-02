'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { WarmButton as Button } from '@/components/onboarding/layout/WarmButton';
import { cn } from '@/lib/utils/cn';
import type { IssueReason } from './importClient';

const PAGE_SIZE = 25;

interface Paging<T> {
  visible: T[];
  total: number;
  from: number;
  page: number;
  pageCount: number;
  setPage: (page: number) => void;
}

/** One page of a list at a time. */
export function usePaging<T>(items: T[]): Paging<T> {
  const [page, setPage] = useState(0);
  const total = items.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // Clamp the page so a shrink can never index past the end (defensive slice).
  const safePage = Math.min(page, pageCount - 1);
  const from = safePage * PAGE_SIZE;
  const visible = items.slice(from, from + PAGE_SIZE);
  return { visible, total, from, page: safePage, pageCount, setPage };
}

export function Pager({ paging }: { paging: Omit<Paging<unknown>, 'visible'> }) {
  const t = useTranslations('import');
  const { total, from, page, pageCount, setPage } = paging;
  return (
    <div className="flex items-center justify-between text-sm text-(--el-text-muted)">
      <span>
        {t('preview.showing', { from: from + 1, to: Math.min(from + PAGE_SIZE, total), total })}
      </span>
      {pageCount > 1 ? (
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setPage(page - 1)}
            disabled={page === 0}
            aria-label={t('preview.pagePrev')}
          >
            <ChevronLeft className="size-4" />
          </Button>
          <span className="px-2 tabular-nums">
            {page + 1} / {pageCount}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setPage(page + 1)}
            disabled={page >= pageCount - 1}
            aria-label={t('preview.pageNext')}
          >
            <ChevronRight className="size-4" />
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Issues by source ID, each with the source's reason, under a notice that says
 *  how many and what follows (MOTIR-13865): the unread ones in the preview, the
 *  incomplete ones on the finished run. */
export function IssueReasons({
  title,
  hint,
  tint,
  issues,
}: {
  title: string;
  hint: string;
  /** The notice's background, as a tint utility. */
  tint: string;
  issues: IssueReason[];
}) {
  const t = useTranslations('import');
  const headingId = useId();
  const paging = usePaging(issues);
  const cell = 'px-(--spacing-control-x-12) py-(--spacing-control-y-8) align-top';
  return (
    <section aria-labelledby={headingId} className="flex w-full flex-col gap-3 text-left">
      <div
        className={cn(
          'rounded-(--radius-card) p-(--spacing-card-padding-12) text-sm text-(--el-text-strong)',
          tint,
        )}
      >
        <h3 id={headingId} className="font-medium">
          {title}
        </h3>
        <p>{hint}</p>
      </div>
      <div className="overflow-x-auto rounded-(--radius-card) border border-(--el-border)">
        <table aria-labelledby={headingId} className="w-full text-sm">
          <thead>
            <tr className="border-b border-(--el-border) text-left text-xs uppercase tracking-wide text-(--el-text-secondary)">
              <th scope="col" className={cn(cell, 'font-medium')}>
                {t('preview.colId')}
              </th>
              <th scope="col" className={cn(cell, 'font-medium')}>
                {t('preview.colReason')}
              </th>
            </tr>
          </thead>
          <tbody>
            {paging.visible.map((issue, i) => (
              // The source may give no id, or the same id twice: the place is the key.
              <tr
                key={paging.from + i}
                className="border-b border-(--el-border-soft) last:border-0"
              >
                <td className={cn(cell, 'font-mono text-xs text-(--el-text-secondary)')}>
                  {issue.externalId ?? t('preview.unreadNoId')}
                </td>
                <td className={cn(cell, 'wrap-anywhere text-(--el-text)')}>{issue.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager paging={paging} />
    </section>
  );
}
