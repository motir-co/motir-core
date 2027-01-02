'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowRight, ChevronRight, LayoutList, X } from 'lucide-react';
import { SelectionReleaseAction } from '@/components/releases/SelectionReleaseAction';
import { Popover } from '@/components/ui/Popover';
import { useBacklogDnd } from './BacklogDndProvider';
import { SprintMenuList } from './SprintMenuList';
import { useProjectAccess } from '../../_components/ProjectAccessProvider';

// The multi-select bulk-action bar (Story 4.2 · Subtask 4.2.5), per
// design/backlog/backlog.mock.html panel 4. Appears above the stack the moment
// ≥1 row is selected: "N selected" + **Move to sprint ▸** (a Popover submenu of
// the project's sprints) + **Move to backlog** + **Clear**. The moves call the
// coordinator's shared bulk executors (4.2.2 `bulkAssignToSprint` /
// `bulkMoveToBacklog` — ONE atomic request), which clear the selection on
// dispatch. The bar sits on the `--el-accent` surface with light controls
// (AA-safe), and the count reads as text (not colour-alone, finding #35).
//
// The two bulk-move buttons are CONTEXTUAL to where the selection currently
// lives (the `bug-backlog-selection-bar-move-to-backlog-always-shown` fix; Jira
// rung 1 — its bulk actions are scoped to the selection origin):
//   * **Move to backlog** is hidden when every selected item is already in the
//     backlog (the move would be a no-op).
//   * **Move to sprint ▸** is hidden when every selected item is already in the
//     SAME sprint (re-picking it would be a no-op).
// A mixed selection (spanning the backlog and/or ≥2 sprints) shows both. The
// gate only hides on CERTAINTY — an item whose region isn't mounted (a collapsed
// sprint → `getSprintIdFor` returns `undefined`) keeps both actions available
// rather than hide one on a guess.

export function SelectionBar() {
  // MOTIR-6174 — both bulk moves assert `sprint:manage`; the Release action asks for
  // its own (MOTIR-13918). An actor with neither has no selection to act on (the rows
  // draw no checkbox) and no bar (HIDE).
  const canMove = useProjectAccess().can('sprint:manage');
  const t = useTranslations('backlog');
  const {
    selectedIds,
    sprints,
    moveItemsToSprint,
    moveItemsToBacklog,
    clearSelection,
    getSprintIdFor,
    canSelect,
    releaseProjectKey,
    releaseSaved,
    focusList,
  } = useBacklogDnd();
  const [sprintMenuOpen, setSprintMenuOpen] = useState(false);

  const count = selectedIds.size;
  // A row click can still select (shift / ⌘), so the bar is gated on the same
  // question, not only on the missing checkbox.
  if (count === 0 || !canSelect) return null;
  const ids = [...selectedIds];

  // Each selected item's current home: a sprint id, null (backlog), or undefined
  // (unknown — region not mounted). Drives the contextual gate above.
  const sprintIds = ids.map((id) => getSprintIdFor(id));
  const everyInBacklog = sprintIds.every((s) => s === null);
  const firstSprint = sprintIds[0];
  const everyInSameSprint = firstSprint != null && sprintIds.every((s) => s === firstSprint);

  return (
    <div
      role="region"
      aria-label={t('selectionBarLabel', { count })}
      data-testid="backlog-selection-bar"
      className="mb-4 flex flex-wrap items-center gap-2 rounded-(--radius-card) bg-(--el-accent) px-(--spacing-card-padding) py-(--spacing-control-y) text-(--el-accent-text) shadow-(--shadow-card)"
    >
      <span className="text-sm font-semibold" data-testid="backlog-selection-count">
        {t('selectedCount', { count })}
      </span>

      {canMove && !everyInSameSprint && (
        <Popover open={sprintMenuOpen} onOpenChange={setSprintMenuOpen}>
          <Popover.Trigger
            disabled={sprints.length === 0}
            className="inline-flex h-(--height-control) items-center gap-1.5 rounded-(--radius-btn) bg-(--el-surface) px-(--spacing-btn-x) text-sm font-medium text-(--el-text) hover:bg-(--el-surface-soft) focus-visible:ring-2 focus-visible:ring-(--el-accent-text) focus-visible:outline-none disabled:opacity-60"
          >
            <ArrowRight className="h-4 w-4" aria-hidden />
            {t('moveToSprint')}
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </Popover.Trigger>
          <Popover.Content width={240} align="start" className="p-0">
            <SprintMenuList
              sprints={sprints}
              currentSprintId={null}
              onPick={(sprintId) => {
                moveItemsToSprint(ids, sprintId);
                setSprintMenuOpen(false);
              }}
            />
          </Popover.Content>
        </Popover>
      )}

      {canMove && !everyInBacklog && (
        <button
          type="button"
          onClick={() => moveItemsToBacklog(ids)}
          className="inline-flex h-(--height-control) items-center gap-1.5 rounded-(--radius-btn) bg-(--el-surface) px-(--spacing-btn-x) text-sm font-medium text-(--el-text) hover:bg-(--el-surface-soft) focus-visible:ring-2 focus-visible:ring-(--el-accent-text) focus-visible:outline-none"
        >
          <LayoutList className="h-4 w-4" aria-hidden />
          {t('moveToBacklog')}
        </button>
      )}

      {releaseProjectKey !== null ? (
        <SelectionReleaseAction
          projectKey={releaseProjectKey}
          cardIds={ids}
          onSaved={releaseSaved}
          focusAfterSave={focusList}
        />
      ) : null}

      <span className="flex-1" />

      <button
        type="button"
        onClick={clearSelection}
        className="inline-flex h-(--height-control) items-center gap-1.5 rounded-(--radius-btn) px-(--spacing-btn-x) text-sm font-medium text-(--el-accent-text) hover:bg-(--el-accent-pressed) focus-visible:ring-2 focus-visible:ring-(--el-accent-text) focus-visible:outline-none"
      >
        <X className="h-4 w-4" aria-hidden />
        {t('clearSelection')}
      </button>
    </div>
  );
}
