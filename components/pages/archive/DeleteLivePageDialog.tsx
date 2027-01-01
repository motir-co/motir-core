'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Archive, Trash2 } from 'lucide-react';
import { useToast } from '@/components/ui/Toast';
import type { PageArchiveSetDto } from '@/lib/dto/pages';
import { useSubPageNames } from './ArchivePageDialog';
import { deleteLivePageRequest } from './archiveClient';
import { ImpactLine, PageDeleteConfirm, confirmBold } from './PageDeleteConfirm';

// THE PERMANENT-DELETE CONFIRM FOR A LIVE PAGE (MOTIR-13838) — design
// MOTIR-13837, panels 7–10. Opened from the page's own ⋯, for a reader who holds
// `page:delete`, and always opened: a delete never runs straight from the menu.
//
// The box differs from the archived page's: it NAMES the live sub-pages that go
// (five, then "and N more", as the archive confirm does), and it says that
// Archive… is the way to be able to get the page back. A sub-page archived on
// its own earlier is neither counted nor taken.
//
// ── WHEN IT FAILS, NOTHING WAS DELETED ─────────────────────────────────────
//   a version approved for a decision, here or in a sub-page → its own sentence,
//                                     the action disabled (a retry cannot help)
//   archived meanwhile              → `onArchived`: the surface shows that state
//   already deleted                 → `onGone`
//   anything else                   → the callout, and the action retries

export interface DeleteLivePageDialogProps {
  page: { id: string; title: string };
  /** The live sub-pages that go with it. */
  set: PageArchiveSetDto;
  onClose: () => void;
  onDeleted: () => void;
  /** It was archived meanwhile, so this confirm no longer describes it. */
  onArchived: () => void;
  /** Somebody deleted it already. */
  onGone: () => void;
}

type LiveDeleteError = 'failed' | 'frozen' | 'frozenSet';

export function DeleteLivePageDialog({
  page,
  set,
  onClose,
  onDeleted,
  onArchived,
  onGone,
}: DeleteLivePageDialogProps) {
  const t = useTranslations('pages.archive.delete');
  const tp = useTranslations('pages');
  const { toast } = useToast();
  const names = useSubPageNames(set, tp('untitled'));
  const [error, setError] = useState<LiveDeleteError | null>(null);
  const { title } = page;
  const count = set.subPageCount;
  const messages: Record<LiveDeleteError, () => string> = {
    failed: () => t('failed', { title }),
    frozen: () => t('live.frozen', { title }),
    frozenSet: () => t('live.frozenSet'),
  };

  async function confirm() {
    setError(null);
    const outcome = await deleteLivePageRequest(page.id);
    if (outcome.ok) {
      // What the server took, which a sub-page added meanwhile can make more than `count`.
      const taken = outcome.result.deletedIds.length - 1;
      toast({ variant: 'success', title: t('deleted', { title, count: taken }) });
      onDeleted();
    } else if (outcome.kind === 'alreadyArchived') onArchived();
    else if (outcome.kind === 'gone') onGone();
    else if (outcome.kind === 'frozen') {
      setError(outcome.pageId === page.id ? 'frozen' : 'frozenSet');
    } else setError('failed');
  }

  return (
    <PageDeleteConfirm
      title={title}
      subPageCount={count}
      error={error === null ? null : messages[error]()}
      blocked={error === 'frozen' || error === 'frozenSet'}
      onConfirm={confirm}
      onClose={onClose}
    >
      {count > 0 ? (
        <ImpactLine icon={Trash2}>{t('live.subPages', { count, names })}</ImpactLine>
      ) : null}
      <ImpactLine icon={Archive}>
        {t.rich('live.archiveInstead', { total: count + 1, b: confirmBold })}
      </ImpactLine>
    </PageDeleteConfirm>
  );
}
