'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Archive, History } from 'lucide-react';
import { useToast } from '@/components/ui/Toast';
import type { DeletePageResultDto } from '@/lib/dto/pages';
import { deletePageRequest } from './archiveClient';
import { ImpactLine, PageDeleteConfirm, confirmBold } from './PageDeleteConfirm';

// THE PERMANENT-DELETE CONFIRM FOR AN ARCHIVED PAGE (Story MOTIR-5755 ·
// MOTIR-7423) — design MOTIR-7416, surface 7, after `DeleteWorkItemDialog`'s
// `archived` variant. Used from the archived page's banner and from a row of the
// Archived pages list (MOTIR-7424); only a Manager (`page:delete`) ever reaches
// it. A LIVE page's is `DeleteLivePageDialog`; both are `PageDeleteConfirm`.
//
// The impact box states the number of pages and that they are all already
// archived (a page archive takes its whole live sub-tree, so the set holds no
// live page), and that their versions and images go.
//
// A 409 `PAGE_NOT_ARCHIVED` (it was restored in another tab) says so in the
// dialog, disables the action and asks the surface to re-read (`onStale`); any
// other failure can be retried. Success toasts "Deleted …" and hands the answer
// to `onDeleted` — the page navigates away, the list drops the row.

export interface DeletePageDialogProps {
  page: { id: string; title: string };
  /** The sub-pages that go with it — the rest of its archive set. */
  subPageCount: number;
  onClose: () => void;
  onDeleted: (result: DeletePageResultDto) => void;
  /** It is no longer archived (restored elsewhere): the surface re-reads. */
  onStale?: () => void;
}

export function DeletePageDialog({
  page,
  subPageCount,
  onClose,
  onDeleted,
  onStale,
}: DeletePageDialogProps) {
  const t = useTranslations('pages.archive');
  const { toast } = useToast();
  const [error, setError] = useState<'failed' | 'notArchived' | null>(null);
  const title = page.title;

  async function confirm() {
    setError(null);
    const outcome = await deletePageRequest(page.id);
    if (outcome.ok) {
      toast({ variant: 'success', title: t('delete.deleted', { title, count: subPageCount }) });
      onDeleted(outcome.result);
      return;
    }
    if (outcome.kind === 'notArchived') {
      setError('notArchived');
      onStale?.();
      return;
    }
    setError('failed');
  }

  return (
    <PageDeleteConfirm
      title={title}
      subPageCount={subPageCount}
      error={
        error === null
          ? null
          : error === 'notArchived'
            ? t('refusal.notArchived', { title })
            : t('delete.failed', { title })
      }
      blocked={error === 'notArchived'}
      onConfirm={confirm}
      onClose={onClose}
    >
      <ImpactLine icon={Archive}>
        {subPageCount === 0
          ? t.rich('delete.impactOne', { b: confirmBold })
          : t.rich('delete.impact', { total: subPageCount + 1, b: confirmBold })}
      </ImpactLine>
      <ImpactLine icon={History}>{t('delete.history')}</ImpactLine>
    </PageDeleteConfirm>
  );
}
