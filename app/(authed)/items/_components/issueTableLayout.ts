import { trackOf, type TreeTableLayout } from '@/components/ui/TreeTable';
import { ISSUE_TITLE_MIN_TRACK } from '@/lib/issues/issueListView';
import type { IssueColumn } from './issueColumns';

/** The row of a table without the Release column, which a project that is not live has. */
const WITHOUT_RELEASES: TreeTableLayout = { row: 'gap-x-4 pr-7' };

/**
 * The row that also holds the Release column (MOTIR-13923; `design/releases/design-notes.md`
 * § *What gives way*). Every column still shows from a list of 1200px, with the tick boxes.
 * The widths follow the list, not the window: 1382px is a list of 1384px inside its border.
 */
const WITH_RELEASES: TreeTableLayout = {
  panel: '@container',
  grid: '[--issue-priority:104px] [--issue-reporter:88px] [--issue-release:78px] @min-[1382px]:[--issue-priority:120px] @min-[1382px]:[--issue-reporter:150px] @min-[1382px]:[--issue-release:104px]',
  row: 'gap-x-3 pr-4',
};

export const issueTableLayout = (releases: boolean): TreeTableLayout =>
  releases ? WITH_RELEASES : WITHOUT_RELEASES;

/** The tracks of a table of these columns: the title takes what the others leave. */
export const issueGridTemplate = (columns: IssueColumn[], tickTrack?: string): string =>
  [
    ...(tickTrack ? [tickTrack] : []),
    `minmax(${ISSUE_TITLE_MIN_TRACK},1fr)`,
    ...columns.slice(1).map(({ width }) => trackOf(width)),
  ].join(' ');
