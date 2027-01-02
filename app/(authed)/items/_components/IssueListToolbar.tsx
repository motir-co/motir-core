import { SurfaceShowOriginalSwitch } from '@/components/workItems/titleTranslation/SurfaceTitleTranslation';
import type { IssueListView, IssueSort } from '@/lib/issues/issueListView';
import type { IssueFilter } from '@/lib/issues/issueListFilter';
import type { FilterAst } from '@/lib/filters/ast';
import type { WorkflowStatusDto } from '@/lib/dto/workflows';
import type { WorkspaceMemberDTO } from '@/lib/dto/workspaces';
import type { SprintDto } from '@/lib/dto/sprints';
import type { CustomFieldDefinitionDTO } from '@/lib/dto/customFields';
import type { ComponentDto } from '@/lib/dto/components';
import type { ProjectFoldersDto } from '@/lib/dto/folders';
import type { FilterReleasesDto } from '@/lib/dto/releases';
import type { LabelDto } from '@/lib/dto/labels';
import type { Viewer } from '@/app/(authed)/filters/_components/savedFiltersClient';
import Link from 'next/link';
import { Archive } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { IssueFilterBar } from './IssueFilterBar';
import { IssueAdvancedFilter } from './IssueAdvancedFilter';
import { SavedFilterDropdown } from './SavedFilterDropdown';
import { IssueViewSwitcher } from './IssueViewSwitcher';
import { NewIssueButton } from './NewIssueButton';
import { NewFolderButton } from './NewFolderButton';
import { isFilterActive } from '@/lib/issues/issueListFilter';
import type { ReaderRoutes } from '@/lib/visitor/routes';

// The /items toolbar (Subtask 2.5.3; view switcher 2.5.8; filter bar 2.5.4;
// advanced builder 6.1.4), per design/work-items/tree.png + list.mock.html +
// filter.mock.html + filter-builder.mock.html:
// [Filter] · [Advanced] · [Tree ▾ / List ▾] · [+ New issue].
//
// - Filter is the URL-driven, multi-select facet bar (IssueFilterBar, 2.5.4) —
//   the quick path. With an active advanced AST beyond facet expressiveness it
//   renders SUPERSEDED (muted + badge + read-only popover).
// - Advanced is the filter BUILDER (IssueAdvancedFilter, 6.1.4) — registry-
//   driven condition rows writing the versioned `?filter=v1:` param.
// - Saved is the saved-filter dropdown (SavedFilterDropdown, 6.2.3) — apply /
//   star / search the project's saved filters + the built-in defaults.
// - The view-switcher (IssueViewSwitcher, 2.5.8) toggles the nested Tree view
//   and the flat sortable List view via `?view=`.
// - New issue reuses the shipped create-issue modal (2.3.3) via NewIssueButton.
//
// All controls carry the active view + sort + filter (the advanced param rides
// INSIDE `filter.advanced`) so navigating one PRESERVES the others (every
// control routes through buildIssueListHref). Server Component — the
// interactive bits are the client children.

export interface IssueListToolbarProps {
  /** The reader's addresses (MOTIR-6888) — a Visitor has no archive to open. */
  routes: ReaderRoutes;
  view: IssueListView;
  sort: IssueSort;
  filter: IssueFilter;
  /** The decoded advanced AST (null when none/invalid — the page decodes). */
  ast: FilterAst | null;
  statuses: WorkflowStatusDto[];
  members: WorkspaceMemberDTO[];
  sprints: SprintDto[];
  /** Epic-5 builder data (Subtask 6.1.5): the project's custom-field
   * definitions, its components, and the active AST's referenced labels. */
  customFields: CustomFieldDefinitionDTO[];
  components: ComponentDto[];
  /** The project's folders by path — the builder's Folder field (MOTIR-5378). */
  folders: ProjectFoldersDto;
  /** The project’s releases, in the order of the Releases page (MOTIR-13923). */
  releases: FilterReleasesDto;
  referencedLabels: LabelDto[];
  /** Project identifier — the Label editor's autocomplete read (6.1.5) AND
   * the [Saved] dropdown's reads (6.2.3). */
  projectKey: string;
  /** The actor's saved-filter tier (Subtask 6.2.3) — powers the [Saved]
   * dropdown's reads and per-row gating. */
  viewer: Viewer;
  /** The project's archived-item count (Story 2.9 · Subtask 2.9.3) — the
   * [Archived] entry-point's count badge; the link is shown regardless, the
   * badge only when > 0. */
  archivedCount: number;
}

export async function IssueListToolbar({
  view,
  sort,
  filter,
  ast,
  statuses,
  members,
  sprints,
  customFields,
  components,
  folders,
  releases,
  referencedLabels,
  projectKey,
  viewer,
  archivedCount,
  routes,
}: IssueListToolbarProps) {
  const t = await getTranslations('issueViews');
  const archivedHref = routes.path('/items/archived');
  return (
    <div className="flex items-center gap-2">
      {/* The [Archived] navigator entry-point (Story 2.9 · Subtask 2.9.3) — a
          quiet ghost link before [Filter] that opens /items/archived, with a
          count badge so the user knows there's something there. Its accessible
          name is the visible "Archived" text (+ count) — deliberately NOT an
          "Archived work items" aria-label, which would be a SUPERSTRING of the
          sidebar "Work Items" nav link and break every getByRole({name:'Work
          Items'}) locator under strict mode (the superstring-label gotcha). */}
      {archivedHref === null ? null : (
        <Link
          href={archivedHref}
          className="inline-flex h-(--height-control) items-center gap-2 rounded-(--radius-btn) border border-transparent px-(--spacing-control-x-12) font-sans text-sm text-(--el-text-secondary) hover:bg-(--el-surface) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
        >
          <Archive className="h-4 w-4 text-(--el-text-muted)" aria-hidden />
          {t('archivedEntry')}
          {archivedCount > 0 ? (
            <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-(--radius-badge) bg-(--el-muted) px-(--spacing-chip-x-6) text-[11px] font-semibold text-(--el-text-secondary)">
              {archivedCount}
            </span>
          ) : null}
        </Link>
      )}
      <IssueFilterBar
        filter={filter}
        statuses={statuses}
        members={members}
        view={view}
        sort={sort}
        ast={ast}
      />
      <IssueAdvancedFilter
        filter={filter}
        ast={ast}
        view={view}
        sort={sort}
        statuses={statuses}
        members={members}
        sprints={sprints}
        customFields={customFields}
        components={components}
        folders={folders}
        releases={releases}
        referencedLabels={referencedLabels}
        projectKey={projectKey}
      />
      <SavedFilterDropdown
        projectKey={projectKey}
        viewer={viewer}
        view={view}
        sort={sort}
        filter={filter}
        ast={ast}
      />
      <IssueViewSwitcher view={view} sort={sort} filter={filter} />
      {/* "New folder" (MOTIR-5344, folders design panel 1) — the unfiltered Tree
          only: the List never shows folders, and a filtered Tree is the static
          context-preserving read with no folder levels to create into. */}
      {view === 'tree' && !isFilterActive(filter) && ast === null ? <NewFolderButton /> : null}
      <SurfaceShowOriginalSwitch />
      <NewIssueButton />
    </div>
  );
}
