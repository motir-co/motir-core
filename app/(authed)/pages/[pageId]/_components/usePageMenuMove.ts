'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useToast } from '@/components/ui/Toast';
import { parentKey } from '@/components/pages/tree/pageTreeRow';
import { usePageMove } from '@/components/pages/tree/usePageMove';
import type { PageParentDto } from '@/lib/dto/pages';

// MOVE TO… FROM THE PAGE ITSELF (MOTIR-13838) — design MOTIR-13837, panels 4–6.
// The write and its refusals are the tree's (`usePageMove`); what differs is what
// follows, because this screen holds no tree of its own to patch:
//
//   • moved → the picker closes, a toast names the place, and the route re-reads
//     (`router.refresh()`), which redraws the breadcrumb and re-keys the sidebar
//     tree on the new path. The editor stays mounted, unsaved words included.
//   • refused → the sentence shows in the picker, which stays open. A place that
//     is GONE also re-reads the picker's list (`epoch` is its key).
//   • THIS page was archived meanwhile → `onArchived`; no other place would take
//     it, so the picker closes.
//
// While a move runs the picker cannot be closed: its answer would be lost.

const NO_LEVELS_TO_PATCH = () => {};

export interface PageMenuMove {
  open: boolean;
  pending: boolean;
  refusal: string | null;
  /** The picker's key: bumped when its list has to be read again. */
  epoch: number;
  start: () => void;
  close: () => void;
  pick: (parent: PageParentDto, place: string) => Promise<void>;
}

export function usePageMenuMove(
  page: { id: string; title: string },
  currentParent: PageParentDto | null,
  onArchived: () => void,
): PageMenuMove {
  const t = useTranslations('pages.tree');
  const router = useRouter();
  const { toast } = useToast();
  const { move } = usePageMove({ refresh: NO_LEVELS_TO_PATCH });
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const { title } = page;

  const pick = async (parent: PageParentDto, place: string) => {
    setPending(true);
    setRefusal(null);
    const from = parentKey(currentParent ?? { kind: 'root' });
    const outcome = await move({ pageId: page.id, from, parent, parentTitle: place });
    // A newer pick took over: it is that one's answer the picker waits for.
    if (!outcome) return;
    setPending(false);
    if (outcome.ok) {
      setOpen(false);
      toast({
        variant: 'success',
        title: parent.kind === 'root' ? t('movedToRoot', { title }) : t('moved', { title, place }),
      });
      router.refresh();
    } else if (outcome.refusal === 'archived') {
      setOpen(false);
      onArchived();
    } else {
      setRefusal(outcome.message);
      if (outcome.refusal === 'gone') setEpoch((n) => n + 1);
    }
  };

  return {
    open,
    pending,
    refusal,
    epoch,
    start: () => {
      setRefusal(null);
      setOpen(true);
    },
    close: () => {
      if (!pending) setOpen(false);
    },
    pick,
  };
}
