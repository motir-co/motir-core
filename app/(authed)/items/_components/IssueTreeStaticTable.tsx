'use client';

import { useSurfaceTitleResolver } from '@/components/workItems/titleTranslation/SurfaceTitleTranslation';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { TreeTable, type TreeTableColumn, type TreeTableRow } from '@/components/ui/TreeTable';
import type { WorkflowDto } from '@/lib/dto/workflows';
import type { WorkspaceMemberDTO } from '@/lib/dto/workspaces';
import { ISSUE_TITLE_MIN_TRACK } from '@/lib/issues/issueListView';
import { buildIssueColumns } from './issueColumns';
import { IssueInlineEditProvider } from './IssueInlineEdit';
import { usePeekRowClick } from './IssueQuickView';
import { useTreeSelection } from './useTreeSelection';
import type { IssueRowData } from './issueRows';
import { useReaderRoutes } from '@/lib/visitor/useReaderRoutes';

// The STATIC (non-lazy) /items tree — used ONLY for the FILTERED view, where
// the read is the context-preserving `getProjectTree` (already bounded by the
// filter, so the whole matched forest is in hand and loading it is fine). The
// UNfiltered tree uses the lazy + sortable `IssueTreeTable` (2.5.14); a filtered
// result is narrowed, so it keeps the simpler whole-forest render with the
// matched nodes' ancestors retained. Headers are plain here (the filtered forest
// comes back key-asc — sorting a context-preserving tree is out of v1 scope).

/** A parent kept only for the match below it can be ticked like any other card. */
const everyRow = () => true;

export interface IssueTreeStaticTableProps {
  rows: TreeTableRow<IssueRowData>[];
  /** The project workflow + workspace members enable inline status/assignee edits
   *  (Subtask 2.5.5); omit them to render read-only cells. */
  workflow?: WorkflowDto;
  members?: WorkspaceMemberDTO[];
}

export function IssueTreeStaticTable({ rows, workflow, members }: IssueTreeStaticTableProps) {
  const routes = useReaderRoutes();
  const t = useTranslations();
  const resolveTitle = useSurfaceTitleResolver();
  // A plain row click opens the quick-view peek (the per-row eye was removed in
  // MOTIR-1306); ⌘/ctrl/middle-click still opens the detail page via the href.
  const onPeekClick = usePeekRowClick();
  const selection = useTreeSelection(everyRow);
  const columns: TreeTableColumn<IssueRowData>[] = buildIssueColumns(t).map(
    ({ key, header, width, align, cell, sortColumn }) => ({
      key,
      // The filtered tree's headers are plain (no sorting here), but the
      // non-sortable trailing actions column (2.5.19) still needs its label
      // hidden — a screen-reader-only "Actions" rather than a visible caption.
      header: sortColumn ? header : <span className="sr-only">{header}</span>,
      headerLabel: header,
      width,
      align,
      cell,
    }),
  );

  // Expand the roots one level so matched descendants are visible under their
  // retained ancestors (the context-preserving filter's whole point).
  const [expandedIds, setExpandedIds] = useState<Set<string>>(
    () => new Set(rows.filter((r) => r.children && r.children.length > 0).map((r) => r.id)),
  );

  const table = (
    <TreeTable
      label={t('issues.list.tableLabel')}
      columns={columns}
      flexMin={ISSUE_TITLE_MIN_TRACK}
      rows={rows}
      selection={selection}
      expandedIds={expandedIds}
      onExpandedChange={setExpandedIds}
      getRowHref={(r) => routes.item(r.identifier)}
      getRowLabel={(r) => `${r.identifier} ${resolveTitle(r.id, r.title).name}`}
      onRowLinkClick={(e, r) => onPeekClick(e, r.identifier)}
      getRowTestId={(r) => `issue-row-${r.identifier}`}
    />
  );

  return workflow && members ? (
    <IssueInlineEditProvider workflow={workflow} members={members}>
      {table}
    </IssueInlineEditProvider>
  ) : (
    table
  );
}
