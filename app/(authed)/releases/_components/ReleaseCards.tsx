'use client';

import { useEffect, useId, useRef } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { IssueTypeIcon } from '@/components/issues/IssueTypeIcon';
import { StatusPill } from '@/components/issues/StatusPill';
import { NotYetReleasedLine } from '@/components/releases/NotYetReleasedLine';
import { ErrorState } from '@/components/ui/ErrorState';
import type { ProjectReleaseDto, ReleasePageGroupDto } from '@/lib/dto/releases';
import { IssueListPager } from '../../items/_components/IssueListPager';
import { CardRowsFrame } from './ReleasePageFrame';

// What is in a release, by status (MOTIR-13921), one page at a time. The number on a group
// is that status's cards in the whole release, and a group that runs on is headed again.

export type CardsState = 'ready' | 'reading' | 'failed';

function Group({ group, release }: { group: ReleasePageGroupDto; release: ProjectReleaseDto }) {
  const t = useTranslations('releases.page');
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      data-testid={`release-group-${group.status}`}
      className="border-t border-(--el-border) first:border-t-0"
    >
      <h2
        id={id}
        className="m-0 flex flex-wrap items-center gap-2 border-b border-(--el-border-soft) bg-(--el-surface-soft) px-(--spacing-card-padding) py-(--spacing-card-padding-8) font-sans text-xs font-medium text-(--el-text-secondary)"
      >
        <StatusPill statusKey={group.status} category={group.category} label={group.label} />{' '}
        <span className="text-sm font-semibold text-(--el-text)">{group.count}</span>{' '}
        {group.continued ? <span>{t('continued')}</span> : null}
      </h2>
      <ul className="m-0 list-none divide-y divide-(--el-border-soft) p-0">
        {group.cards.map((card) => (
          <li key={card.id}>
            <Link
              href={`/items/${card.key}`}
              data-testid="release-card"
              className="group flex items-start gap-2 px-(--spacing-card-padding) py-(--spacing-control-y-8) text-sm leading-5 hover:bg-(--el-surface) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none focus-visible:ring-inset"
            >
              <IssueTypeIcon type={card.kind} className="mt-0.5 size-4 shrink-0" />
              <span className="shrink-0 font-mono text-xs leading-5 text-(--el-text-identifier)">
                {card.key}
              </span>{' '}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="min-w-0 break-words text-(--el-text) group-hover:underline">
                  {card.title}
                </span>{' '}
                <NotYetReleasedLine category={group.category} release={release} />
              </span>{' '}
              {card.points === null ? null : (
                <span className="shrink-0 text-xs leading-5 text-(--el-text-secondary)">
                  {t('cardPoints', { count: card.points })}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ReleaseCards({
  release,
  groups,
  pager,
  state,
  retrying,
  onPage,
  onRetry,
}: {
  release: ProjectReleaseDto;
  groups: ReleasePageGroupDto[];
  /** With the page that was asked for, also before it is here. */
  pager: { total: number; page: number; pageSize: number };
  state: CardsState;
  retrying: boolean;
  onPage: (page: number) => void;
  onRetry: () => void;
}) {
  const t = useTranslations('releases');
  const pagerRef = useRef<HTMLDivElement>(null);
  const turned = useRef(false);

  // The focus stays on the pager. An arrow that is off on this page can't keep it.
  useEffect(() => {
    if (!turned.current) return;
    turned.current = false;
    const focused = document.activeElement;
    if (focused === document.body || focused?.matches(':disabled')) {
      pagerRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
    }
  }, [pager.page]);

  return (
    <section
      aria-label={t('form.work.label')}
      aria-busy={state === 'reading'}
      data-surface="card"
      className="overflow-hidden rounded-(--radius-card) border border-(--el-border) bg-(--el-card) shadow-(--shadow-card)"
    >
      {state === 'reading' ? (
        <>
          <p role="status" className="sr-only">
            {t('page.reading')}
          </p>
          <div className="animate-pulse" aria-hidden>
            <CardRowsFrame rows={8} />
          </div>
        </>
      ) : state === 'failed' ? (
        <div className="p-(--spacing-card-padding)">
          <ErrorState
            title={t('page.cardsError')}
            description={t('page.cardsErrorBody')}
            retry={onRetry}
            retryLabel={t('readError.retry')}
            retryPending={retrying}
          />
        </div>
      ) : (
        groups.map((group) => <Group key={group.status} group={group} release={release} />)
      )}
      {pager.total > pager.pageSize ? (
        <div ref={pagerRef}>
          <IssueListPager
            {...pager}
            onPage={(page) => {
              turned.current = true;
              onPage(page);
            }}
          />
        </div>
      ) : null}
    </section>
  );
}
