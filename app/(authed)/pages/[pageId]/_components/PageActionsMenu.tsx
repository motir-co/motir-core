'use client';

import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Archive, FolderInput, Trash2 } from 'lucide-react';
import { FolderPickerPopover } from '@/components/folders/FolderPicker';
import { FolderRowMenu, type FolderMenuEntry } from '@/components/folders/FolderRowMenu';
import { ArchivePageDialog } from '@/components/pages/archive/ArchivePageDialog';
import { DeleteLivePageDialog } from '@/components/pages/archive/DeleteLivePageDialog';
import { useArchivePage } from '@/components/pages/archive/useArchivePage';
import { PagePlacementPicker } from '@/components/pages/tree/PagePlacementPicker';
import type { LevelKey } from '@/components/pages/tree/pageTreeRow';
import { useToast } from '@/components/ui/Toast';
import type { PageParentDto } from '@/lib/dto/pages';
import { usePageMenuDelete } from './usePageMenuDelete';
import { usePageMenuMove } from './usePageMenuMove';

// THE PAGE'S OWN ⋯ (Story MOTIR-5755 · MOTIR-7423, MOTIR-13838) — design
// MOTIR-7416 surface 2, and MOTIR-13837. The title row's trailing end, after
// History: a `Button` secondary sm square holding `Ellipsis`, labelled "Page
// actions for {title}", opening a menu in the `FolderRowMenu` grammar:
//
//   Move to… · Archive…            a reader who may edit pages
//   ───────
//   Delete…                        only with `page:delete`; an entry a reader may
//                                  not use is left out, never drawn disabled
//
// Rendered only for a reader who may write the page — a viewer would find
// nothing in it — and never on an archived page, whose banner carries its actions.
// It is the door on the page route: the route's sidebar tree is navigation only
// (MOTIR-7375's approved design), so it carries no row menu.
//
// Neither a move nor an archive navigates: the page re-reads itself
// (`router.refresh()`). A delete leaves for `/pages`. When a layer opened from
// here closes, focus returns to the ⋯ — the menu itself does not take it back,
// because the entry that was chosen decides where focus goes.

export interface PageActionsMenuProps {
  page: { id: string; title: string };
  /** The page's parent's title, for Undo's restored-elsewhere reason. */
  parentTitle?: string | null;
  /** `page:delete`: the menu ends with Delete…. */
  canDelete?: boolean;
  /**
   * Where the page sits now. `null` when it could not be read: Move to… is then
   * disabled, because its picker would name the wrong place as the current one.
   */
  currentParent?: PageParentDto | null;
  /** The rows on the way to that place, root-first, the place included. */
  placePath?: LevelKey[];
}

const NO_PATH: LevelKey[] = [];

/** Focus back on the ⋯ once the picker or a dialog has closed and left it nowhere. */
function useFocusReturn(layerOpen: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !layerOpen && document.activeElement === document.body) {
      ref.current?.querySelector('button')?.focus();
    }
    wasOpen.current = layerOpen;
  }, [layerOpen]);
  return ref;
}

export function PageActionsMenu({
  page,
  parentTitle,
  canDelete = false,
  currentParent = null,
  placePath = NO_PATH,
}: PageActionsMenuProps) {
  const t = useTranslations('pages.archive');
  const tf = useTranslations('folders');
  const router = useRouter();
  const { toast } = useToast();
  const refresh = () => router.refresh();
  const archive = useArchivePage({ onArchived: refresh, onRestored: refresh, onStale: refresh });
  // Archived by somebody else while the picker or the confirm was open.
  const onArchivedMeanwhile = () => {
    toast({
      variant: 'error',
      title: t('refusal.alreadyArchived', { title: page.title }),
      description: t('refusal.alreadyArchivedBody'),
    });
    refresh();
  };
  const move = usePageMenuMove(page, currentParent, onArchivedMeanwhile);
  const del = usePageMenuDelete(page);
  const ref = useFocusReturn(move.open || del.set !== null || archive.confirm !== null);
  const busy = archive.pendingId !== null || del.reading || move.pending;

  const entries: FolderMenuEntry[] = [
    {
      kind: 'item',
      key: 'move-to',
      label: tf('moveTo'),
      icon: FolderInput,
      disabled: currentParent === null || move.pending,
      onSelect: move.start,
    },
    {
      kind: 'item',
      key: 'archive',
      label: t('menuItem'),
      icon: Archive,
      disabled: busy,
      onSelect: () => archive.request({ id: page.id, title: page.title, parentTitle }),
    },
  ];
  if (canDelete) {
    entries.push(
      { kind: 'separator', key: 'delete-separator' },
      {
        kind: 'item',
        key: 'delete',
        label: t('delete.menuItem'),
        icon: Trash2,
        tone: 'danger',
        disabled: busy,
        onSelect: () => void del.start(),
      },
    );
  }

  return (
    <div ref={ref} className="flex">
      <FolderPickerPopover
        open={move.open}
        onOpenChange={(next) => {
          if (!next) move.close();
        }}
        anchor={
          <FolderRowMenu
            trigger="button"
            label={t('pageActions', { title: page.title })}
            entries={entries}
          />
        }
      >
        {move.open && currentParent ? (
          <PagePlacementPicker
            key={move.epoch}
            pageId={page.id}
            title={page.title}
            currentParent={currentParent}
            openPath={placePath}
            refusal={move.refusal}
            pending={move.pending}
            onPick={(parent, place) => void move.pick(parent, place)}
            onDismiss={move.close}
          />
        ) : null}
      </FolderPickerPopover>
      {archive.confirm ? <ArchivePageDialog {...archive.confirm} /> : null}
      {del.set ? (
        <DeleteLivePageDialog
          page={page}
          set={del.set}
          onClose={del.close}
          onDeleted={del.leave}
          onArchived={() => {
            del.close();
            onArchivedMeanwhile();
          }}
          onGone={del.leaveGone}
        />
      ) : null}
    </div>
  );
}
