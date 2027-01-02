'use client';

import { useSurfaceTitleResolver } from '@/components/workItems/titleTranslation/SurfaceTitleTranslation';
import { useCallback } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Checkbox } from '@/components/ui/Checkbox';
import { SELECTION_BOX, SELECTION_TRACK } from '@/components/ui/TreeTable';
import { cn } from '@/lib/utils/cn';
import {
  buildIssueListHref,
  nextSort,
  type IssueSort,
  type IssueSortColumn,
} from '@/lib/issues/issueListView';
import type { IssueFilter } from '@/lib/issues/issueListFilter';
import type { WorkflowDto } from '@/lib/dto/workflows';
import type { WorkspaceMemberDTO } from '@/lib/dto/workspaces';
import { buildIssueColumns } from './issueColumns';
import { issueGridTemplate, issueTableLayout } from './issueTableLayout';
import { IssueInlineEditProvider } from './IssueInlineEdit';
import { IssueListPager } from './IssueListPager';
import { PlainHeading } from './issueCellPrimitives';
import { usePeekRowClick } from './IssueQuickView';
import { useItemsSelection } from './ItemsSelection';
import type { IssueRowData } from './issueRows';
import { useReaderRoutes } from '@/lib/visitor/useReaderRoutes';

// The flat, sortable LIST table (Subtask 2.5.8) — the `view=list` rendering the
// [Tree ▾] switcher toggles to, per design/work-items/list.mock.html. Same
// columns + cells as the Tree (issueColumns), but UN-NESTED (no indent, no
// chevrons) and with SORTABLE column headers. The rows arrive already sorted by
// the active column (the Server Component's flat DB read, getProjectIssuesList);
// clicking a header just navigates to the new ?sort= URL, so the server re-reads
// in the new order — sort state lives in the URL (shareable / reload-safe), the
// same serialization Epic 6's saved views will persist. No client re-sorting.
//
// A11y mirrors the TreeTable row pattern: each row is a positioned container
// with a STRETCHED link (absolute inset-0 z-0) covering it, so clicking anywhere
// navigates; the static cells stay below the link. Sortable headers are buttons
// inside role="columnheader" cells carrying aria-sort — required by the 2.5.6
// strict shell-a11y sweep, which exercises this view.

export interface IssueListTableProps {
  rows: IssueRowData[];
  sort: IssueSort;
  /** Preserved across a header-sort / page navigation (filtering applies to the List too). */
  filter: IssueFilter;
  /** The server-paged window (Subtask 2.5.12) — drives the footer pager. */
  pagination: { total: number; page: number; pageSize: number };
  /** The project workflow + workspace members enable inline status/assignee edits
   *  (Subtask 2.5.5); omit them to render read-only cells. */
  workflow?: WorkflowDto;
  members?: WorkspaceMemberDTO[];
  /** With the Release column: a live project's member reads it (MOTIR-13923). */
  releases?: boolean;
}

export function IssueListTable({
  rows,
  sort,
  filter,
  pagination,
  workflow,
  members,
  releases = false,
}: IssueListTableProps) {
  const routes = useReaderRoutes();
  const router = useRouter();
  const pathname = usePathname();
  const t = useTranslations();
  const resolveTitle = useSurfaceTitleResolver();
  const columns = buildIssueColumns(t, { releases });
  const layout = issueTableLayout(releases);
  const selection = useItemsSelection();
  // A plain click on the whole-row link opens the quick-view peek (the eye
  // trigger was removed in MOTIR-1306); ⌘/ctrl/middle-click still opens the
  // detail page via the link's real href.
  const onPeekClick = usePeekRowClick();

  // The grid template mirrors the TreeTable: the Title column flexes (floored at
  // ISSUE_TITLE_MIN_TRACK so it can't collapse onto the Type chip under width
  // pressure — bug MOTIR-1307), the rest take their fixed widths (Type 116 ·
  // Priority 120 · Assignee 150 · Reporter 150 · Est. 72 · Points 80 · Status
  // 168, which holds the decision-waiting glyph and the To fix tag — MOTIR-5881,
  // MOTIR-6610). Status is the last
  // track: MOTIR-4258 removed the 76px Actions column.
  const gridTemplate = issueGridTemplate(columns, selection ? SELECTION_TRACK : undefined);

  const onSort = useCallback(
    (column: IssueSortColumn) => {
      // A sort change resets to page 1 (the new order invalidates the old page).
      router.push(
        buildIssueListHref(pathname, { view: 'list', sort: nextSort(sort, column), filter }),
      );
    },
    [router, pathname, sort, filter],
  );

  const onPage = useCallback(
    (page: number) => {
      router.push(buildIssueListHref(pathname, { view: 'list', sort, filter, page }));
    },
    [router, pathname, sort, filter],
  );

  const table = (
    // `data-tilt` floats this panel under the 3D / Immersive style (size-gated:
    // deep resting shadow, no cursor tilt); `data-surface` opts it into the
    // surface-material layer (glass frost / aurora glow). Both inert otherwise.
    <div
      data-tilt=""
      data-surface="card"
      className={cn(
        'overflow-hidden rounded-(--radius-card) border border-(--el-border)',
        layout.panel,
      )}
    >
      <div
        role="table"
        aria-label={t('issues.list.tableLabel')}
        // Takes the focus after a saved selection, and is no tab stop.
        tabIndex={selection ? -1 : undefined}
        className={cn(
          'w-full text-sm focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none focus-visible:ring-inset',
          layout.grid,
        )}
        data-testid="issue-list-table"
      >
        {/* Header — sortable column buttons. */}
        <div role="rowgroup">
          <div
            role="row"
            className={cn(
              'sticky top-0 z-20 grid items-center border-b border-(--el-border) bg-(--el-surface-soft) pl-4',
              layout.row,
            )}
            style={{ gridTemplateColumns: gridTemplate, height: 40 }}
          >
            {selection ? (
              <div role="columnheader">
                <span className="sr-only">{t('issues.list.select.column')}</span>
              </div>
            ) : null}
            {columns.map((col) => {
              // A column nothing sorts by (Release) has a plain heading.
              if (!col.sortColumn) {
                return (
                  <div
                    key={col.key}
                    role="columnheader"
                    className={cn(
                      'flex min-w-0 items-center',
                      col.align === 'end' && 'justify-end',
                    )}
                  >
                    <PlainHeading>{col.header}</PlainHeading>
                  </div>
                );
              }
              const sortColumn = col.sortColumn;
              const active = sort.column === sortColumn;
              const ariaSort = active
                ? sort.direction === 'asc'
                  ? 'ascending'
                  : 'descending'
                : 'none';
              const Caret = active && sort.direction === 'desc' ? ChevronDown : ChevronUp;
              return (
                <div
                  key={col.key}
                  role="columnheader"
                  aria-sort={ariaSort}
                  className={cn('flex min-w-0 items-center', col.align === 'end' && 'justify-end')}
                >
                  <button
                    type="button"
                    onClick={() => onSort(sortColumn)}
                    title={t('issues.list.sortBy', { header: col.header })}
                    className="group/sort inline-flex max-w-full items-center gap-1 text-[11px] font-semibold tracking-wider text-(--el-text-secondary) uppercase hover:text-(--el-text) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
                  >
                    <span className="truncate">{col.header}</span>
                    <Caret
                      aria-hidden
                      className={cn(
                        'h-3.5 w-3.5 shrink-0 transition-opacity',
                        active
                          ? 'text-(--el-text-secondary) opacity-100'
                          : 'text-(--el-text-faint) opacity-0 group-hover/sort:opacity-60',
                      )}
                    />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* Body — flat rows, each a stretched link to the issue detail. */}
        <div role="rowgroup">
          {rows.map((row) => {
            const label = `${row.identifier} ${resolveTitle(row.id, row.title).name}`;
            const ticked = selection?.selected.has(row.id) ?? false;
            return (
              <div
                key={row.identifier}
                role="row"
                data-testid={`issue-row-${row.identifier}`}
                className={cn(
                  layout.row,
                  'group relative grid items-center border-b border-(--el-border) pl-4 last:border-b-0 hover:bg-(--el-surface) focus-within:ring-2 focus-within:ring-(--focus-ring-color) focus-within:outline-none focus-within:-outline-offset-2',
                  ticked && 'bg-(--el-selection-bg)',
                )}
                style={{ gridTemplateColumns: gridTemplate, height: 44 }}
              >
                {selection ? (
                  <div role="cell" className="self-stretch">
                    <Checkbox
                      checked={ticked}
                      onChange={() => selection.toggle(row.id)}
                      label={label}
                      stateLabels={{
                        checked: t('issues.list.select.selected'),
                        unchecked: t('issues.list.select.notSelected'),
                      }}
                      className={SELECTION_BOX}
                    />
                  </div>
                ) : null}
                {columns.map((col, i) => (
                  <div
                    key={col.key}
                    role="cell"
                    className={cn(
                      'flex min-w-0 items-center',
                      col.align === 'end' && 'justify-end',
                    )}
                  >
                    {/* The stretched link lives INSIDE the first cell, not as a
                      direct child of role="row" — a row may only contain cell /
                      columnheader children (aria-required-children). The cell is
                      static, so `absolute inset-0` still resolves against the
                      relative ROW and covers the whole row, and the cell content
                      stays below it so clicking anywhere navigates — the same
                      shape TreeTable uses for its first gridcell. */}
                    {i === 0 ? (
                      <Link
                        href={routes.item(row.identifier)}
                        aria-label={label}
                        onClick={(e) => onPeekClick(e, row.identifier)}
                        className="absolute inset-0 z-0 focus:outline-none"
                      />
                    ) : null}
                    {col.cell(row)}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>

      {/* Pagination footer — the last row inside the bordered box (2.5.12). */}
      <IssueListPager
        total={pagination.total}
        page={pagination.page}
        pageSize={pagination.pageSize}
        onPage={onPage}
      />
    </div>
  );

  return workflow && members ? (
    <IssueInlineEditProvider workflow={workflow} members={members}>
      {table}
    </IssueInlineEditProvider>
  ) : (
    table
  );
}
