'use client';

import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { X } from 'lucide-react';
import { useNotifyIssuesChanged } from '@/app/(authed)/_components/CreateIssueProvider';
import { SelectionReleaseAction } from '@/components/releases/SelectionReleaseAction';
import { useParentsFollow } from '@/components/releases/useParentsFollow';

// THE ITEMS LIST'S SELECTION (Story MOTIR-7139 · MOTIR-13917), drawn by
// `design/releases/releases--add-cards.mock.html` panel 6: the cards a person ticked, and
// the bar above the table.
//
// ⚠️ IT IS HELD ABOVE THE TABLES, WHICH ARE REBUILT. The page mounts it around the
// `<Suspense>` that a page turn and a sort re-key, and keys it by the view and the filter,
// so those two empty it and nothing else does. A reader who gets no selection gets no
// provider, and the tables then draw no tick.

interface ItemsSelection {
  selected: ReadonlySet<string>;
  toggle: (id: string) => void;
}

const ItemsSelectionContext = createContext<ItemsSelection | null>(null);

/** The selection, or null for a reader who has none. */
export const useItemsSelection = () => useContext(ItemsSelectionContext);

export function ItemsSelectionProvider({
  projectKey,
  children,
}: {
  projectKey: string;
  children: ReactNode;
}) {
  const t = useTranslations('backlog');
  const router = useRouter();
  const notifyIssuesChanged = useNotifyIssuesChanged();
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const region = useRef<HTMLDivElement>(null);

  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  const value = useMemo(() => ({ selected, toggle }), [selected, toggle]);

  // The server-rendered rows, and the tree, which holds its own.
  const readAgain = () => {
    router.refresh();
    notifyIssuesChanged();
  };
  const parentsFollow = useParentsFollow(readAgain);

  const clear = () => setSelected(new Set());
  const focusTable = () =>
    region.current
      ?.querySelector<HTMLElement>('[role="treegrid"] [role="row"][tabindex="0"], [role="table"]')
      ?.focus();
  const count = selected.size;

  return (
    <ItemsSelectionContext.Provider value={value}>
      <div ref={region}>
        {count > 0 ? (
          // The backlog's bar, with the one thing this selection can do.
          <div
            role="region"
            aria-label={t('selectionBarLabel', { count })}
            data-testid="items-selection-bar"
            className="mb-4 flex flex-wrap items-center gap-2 rounded-(--radius-card) bg-(--el-accent) px-(--spacing-card-padding) py-(--spacing-control-y) text-(--el-accent-text) shadow-(--shadow-card)"
          >
            <span className="text-sm font-semibold">{t('selectedCount', { count })}</span>
            <SelectionReleaseAction
              projectKey={projectKey}
              cardIds={[...selected]}
              onSaved={(saved) => {
                clear();
                readAgain();
                parentsFollow(saved);
              }}
              focusAfterSave={focusTable}
            />
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => {
                clear();
                focusTable();
              }}
              className="inline-flex h-(--height-control) items-center gap-1.5 rounded-(--radius-btn) px-(--spacing-btn-x) text-sm font-medium text-(--el-accent-text) hover:bg-(--el-accent-pressed) focus-visible:ring-2 focus-visible:ring-(--el-accent-text) focus-visible:outline-none"
            >
              <X className="h-4 w-4" aria-hidden />
              {t('clearSelection')}
            </button>
          </div>
        ) : null}
        {children}
      </div>
    </ItemsSelectionContext.Provider>
  );
}
