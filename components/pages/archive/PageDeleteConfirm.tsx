'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Trash2, TriangleAlert, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';

// THE PERMANENT-DELETE CONFIRM'S FRAME — what `DeletePageDialog` (an archived
// page, MOTIR-7423) and `DeleteLivePageDialog` (a live one, MOTIR-13838) share:
// the title, the body that says what goes and that it cannot be undone, the
// impact box, the failure callout and the danger action. Each dialog supplies
// its own box lines, its own request and its own refusals.
//
// `Modal` sm as an `alertdialog`, focus on Cancel. The action is the DANGER
// button, stating the magnitude ("Delete 5 pages" / "Delete page") —
// `bg-(--el-danger)` with `--el-danger-text`, that ink's one legal pairing.
//
// While it runs, Cancel, ×, Esc and the scrim do nothing: the delete is atomic
// and cannot be abandoned half way. A failure keeps the dialog open with a
// callout, scrolled into view where the dialog is taller than the window.

export interface PageDeleteConfirmProps {
  /** The page's title as the surface shows it (Untitled already resolved). */
  title: string;
  /** The sub-pages that go with it. */
  subPageCount: number;
  /** The impact box's lines — {@link ImpactLine}s. */
  children: ReactNode;
  /** The failure sentence, or `null`. */
  error: string | null;
  /** The failure cannot be retried: the action is disabled. */
  blocked: boolean;
  /** Runs the delete; the action shows its progress until this settles. */
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/** The emphasis inside a confirm's sentences. */
export const confirmBold = (chunks: ReactNode) => (
  <strong className="font-semibold text-(--el-text-strong)">{chunks}</strong>
);

/** One line of the impact box. */
export function ImpactLine({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <li className="flex gap-2">
      <Icon className="mt-0.5 size-4 shrink-0 text-(--el-text-secondary)" aria-hidden />
      <span>{children}</span>
    </li>
  );
}

function FailureCallout({ children }: { children: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [children]);
  return (
    <div
      ref={ref}
      role="alert"
      className="flex gap-2 rounded-(--radius-card) border border-(--el-danger) bg-(--el-danger-surface) p-(--spacing-card-padding) text-sm text-(--el-danger-surface-text)"
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-(--el-danger-on-surface)" aria-hidden />
      <span>{children}</span>
    </div>
  );
}

export function PageDeleteConfirm({
  title,
  subPageCount,
  children,
  error,
  blocked,
  onConfirm,
  onClose,
}: PageDeleteConfirmProps) {
  const t = useTranslations('pages.archive.delete');
  const tc = useTranslations('common');
  const [deleting, setDeleting] = useState(false);
  // A double click lands twice in one render, before `deleting` disables the action.
  const inFlight = useRef(false);
  const single = subPageCount === 0;
  const action = single ? t('actionOne') : t('action', { total: subPageCount + 1 });

  async function confirm() {
    if (inFlight.current) return;
    inFlight.current = true;
    setDeleting(true);
    await onConfirm();
    inFlight.current = false;
    setDeleting(false);
  }

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !deleting) onClose();
      }}
      size="sm"
      role="alertdialog"
      title={t('title', { title })}
    >
      <Modal.Body className="gap-4" aria-busy={deleting || undefined}>
        <p className="text-sm text-(--el-text-secondary)">
          {single
            ? t.rich('bodyOne', { title, b: confirmBold })
            : t.rich('body', { title, count: subPageCount, b: confirmBold })}
        </p>
        <ul className="flex flex-col gap-2 rounded-(--radius-card) bg-(--el-surface-soft) p-(--spacing-card-padding) text-sm text-(--el-text-secondary)">
          {children}
        </ul>
        {error !== null ? <FailureCallout>{error}</FailureCallout> : null}
      </Modal.Body>
      <Modal.Footer>
        <Button type="button" variant="secondary" onClick={onClose} disabled={deleting} autoFocus>
          {tc('cancel')}
        </Button>
        <Button
          type="button"
          variant="danger"
          loading={deleting}
          disabled={blocked}
          leftIcon={<Trash2 className="size-4" aria-hidden />}
          onClick={() => void confirm()}
        >
          {deleting ? t('deleting') : action}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
