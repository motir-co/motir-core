'use client';

import { useMemo } from 'react';
import { useTranslations } from 'next-intl';
import type { TreeTableSelection } from '@/components/ui/TreeTable';
import { useItemsSelection } from './ItemsSelection';

/** The items list's selection as a tree takes it. Pass a stable `canSelect`. */
export function useTreeSelection<Row>(
  canSelect: (row: Row) => boolean,
): TreeTableSelection<Row> | undefined {
  const t = useTranslations('issues.list.select');
  const selection = useItemsSelection();
  return useMemo(
    () =>
      selection
        ? {
            selectedIds: selection.selected,
            onToggle: selection.toggle,
            canSelect,
            columnLabel: t('column'),
            stateLabels: { checked: t('selected'), unchecked: t('notSelected') },
          }
        : undefined,
    [selection, canSelect, t],
  );
}
