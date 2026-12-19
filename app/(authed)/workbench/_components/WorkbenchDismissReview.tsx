'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Undo2 } from 'lucide-react';
import { DismissReviewDialog, dismissReviewRequest } from '@/components/approvals/DismissReview';
import { Button } from '@/components/ui/Button';
import { useToast } from '@/components/ui/Toast';

// DISMISS THE REVIEW ON A TO FIX ROW (MOTIR-12999; `design/workbench/design-notes.md` § 46,
// `workbench--to-fix--dismiss-review.mock.html` W1–W7): the control at the LEFT end of the
// repairs slot, and the shipped dismissal dialog it opens — the dialog, its copy and its
// refusals are `DismissReview.tsx`'s, unchanged.
//
// ⚠️ IT NEVER OPENS THE CARD. The row's stretched link covers the whole row; this sits above
// it (`relative z-10`) so a press lands on the button and the dialog, not on the link.
//
// ⚠️ THE ANSWER IS THE SERVER'S, and the list re-reads it: after a success the card has left
// To fix (the row is held in place as *Cleared* by the list's own rule) and its approval is
// under Waiting on you. A refusal (`stale`, `already`, `notStanding`) changes nothing and its
// *Show the current version* link re-reads the same list.

export function WorkbenchDismissReview({
  itemKey,
  subjectVersion,
  onDismissed,
  request = dismissReviewRequest,
}: {
  itemKey: string;
  /** The version the row's send-back stands at — what the dismissal is checked against. */
  subjectVersion: string;
  /** Re-read the list: `useWorkbenchWindow`'s refetch, never a route refresh. */
  onDismissed: () => void;
  /** Injected by tests. */
  request?: typeof dismissReviewRequest;
}) {
  const t = useTranslations('workbench');
  const tDismiss = useTranslations('approvalGate.reviewPath.dismiss');
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="relative z-10"
        leftIcon={<Undo2 className="h-4 w-4" aria-hidden />}
        aria-label={t('toFix.dismissAria', { key: itemKey })}
        data-testid={`workbench-dismiss-review-${itemKey}`}
        onClick={() => setOpen(true)}
      >
        {tDismiss('button')}
      </Button>
      {open ? (
        <DismissReviewDialog
          identifier={itemKey}
          subjectVersion={subjectVersion}
          request={request}
          onClose={() => setOpen(false)}
          onDismissed={() => {
            setOpen(false);
            toast({
              variant: 'success',
              title: t('toFix.dismiss.toastTitle'),
              description: t('toFix.dismiss.toastBody', { key: itemKey }),
            });
            onDismissed();
          }}
          onReread={() => {
            setOpen(false);
            onDismissed();
          }}
        />
      ) : null}
    </>
  );
}
