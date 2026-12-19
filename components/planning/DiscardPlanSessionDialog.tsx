'use client';

import { useRef, useState } from 'react';
import { AlertCircle, ArrowUpRight, Link2, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { discardPlanSession } from '@/lib/planning/planChangeClient';
import { PlanEditsClientError } from '@/lib/planning/planEditsClient';

// THE DISCARD CONFIRMATION (Bug MOTIR-13020; design MOTIR-13021,
// `design/workbench/design-notes.md` § 43.3, mock `workbench--to-resume--discard.mock.html`
// panels 5–11). ONE dialog, drawn from the To resume entry and from the failure notice behind
// Open, so both say the same thing about the same act.
//
// Composed from the shipped `Modal` the way `PlanRestartDialog` is, with its tinted consequence
// lines. Focus lands on **Keep it** (the first control); the confirm is `danger`, because a
// discard cannot be undone. The body is built from what is true of THIS plan: its proposal count,
// whether another plan waits in the session, and whether work items are held for it.
//
// The dialog owns the discard call and its three endings:
//   · done      → `onDiscarded` (the surface drops the entry / notice and toasts), dialog closes;
//   · failed    → stays open with the error line, and the confirm reads *Try again*;
//   · refused   → the session was resumed or ended meanwhile: the SAME dialog turns into *Plan
//                 not discarded* with the reason and Close, and closing asks the surface behind
//                 it to re-read (`onRefusedClosed`).

export interface DiscardPlanSessionSummary {
  /** How many items the plan proposed so far (0: no plan, or nothing written yet). */
  itemCount: number;
  /** Another plan waits in the session: it is kept, and the session does not end. */
  keptPlanTitle: string | null;
  hasKeptPlan: boolean;
  /** The plan or its session holds work items, which go back to their earlier status. */
  holdsWork: boolean;
}

type Refusal = 'resumed' | 'ended';

/** The refusal a discard's stable code means — TOTAL over the codes the door answers with. */
export function discardRefusalOf(code: string | null | undefined): Refusal | null {
  switch (code) {
    case 'RESUME_ALREADY_STARTED':
      return 'resumed';
    case 'PLAN_SESSION_ENDED':
    case 'SESSION_ENDED':
    case 'SESSION_NOT_FAILED':
    case 'PLAN_SESSION_NOT_FOUND':
      return 'ended';
    default:
      return null;
  }
}

export function DiscardPlanSessionDialog({
  open,
  sessionId,
  summary,
  onClose,
  onDiscarded,
  onRefusedClosed,
}: {
  open: boolean;
  sessionId: string;
  summary: DiscardPlanSessionSummary;
  /** Keep it, Escape, the close control and a scrim click: nothing changed. */
  onClose: () => void;
  /** The discard landed. The caller removes the entry / notice and says so. */
  onDiscarded: (outcome: 'ended' | 'cleared') => void;
  /** The dialog that told the person it was refused was closed: re-read what is behind it. */
  onRefusedClosed: () => void;
}) {
  const t = useTranslations('workbench.planningSession.discard');
  const [confirming, setConfirming] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const inFlight = useRef(false);

  async function onConfirm() {
    if (inFlight.current) return;
    inFlight.current = true;
    setConfirming(true);
    setFailed(false);
    try {
      const result = await discardPlanSession(sessionId);
      onDiscarded(result.outcome);
    } catch (err) {
      const code = err instanceof PlanEditsClientError ? err.code : null;
      const refused = discardRefusalOf(code);
      if (refused) setRefusal(refused);
      else setFailed(true);
    } finally {
      inFlight.current = false;
      setConfirming(false);
    }
  }

  if (refusal !== null) {
    return (
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next) onRefusedClosed();
        }}
        role="alertdialog"
        size="md"
        title={t('notDiscardedTitle')}
        description={t(`refused.${refusal}`)}
      >
        <div data-testid="discard-session-refused" data-refusal={refusal} className="contents">
          <Modal.Body className="gap-3">
            <p className="flex items-start gap-1.5 text-[13px] text-(--el-text)">
              <AlertCircle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--el-danger)"
                aria-hidden="true"
              />
              <span>{t(`refused.${refusal}`)}</span>
            </p>
          </Modal.Body>
          <Modal.Footer>
            <Button
              variant="secondary"
              size="sm"
              onClick={onRefusedClosed}
              data-testid="discard-session-refused-close"
            >
              {t('close')}
            </Button>
          </Modal.Footer>
        </div>
      </Modal>
    );
  }

  const body = summary.itemCount > 0 ? t('body', { n: summary.itemCount }) : t('bodyEmpty');
  return (
    <Modal
      open={open}
      // Escape, × and the scrim all mean Keep it — except while the discard is in flight, when
      // the dialog stays until it lands.
      onOpenChange={(next) => {
        if (!next && !confirming) onClose();
      }}
      role="alertdialog"
      size="md"
      title={t('title')}
      description={body}
    >
      <div data-testid="discard-session-dialog" className="contents">
        <Modal.Body className="gap-3" aria-busy={confirming || undefined}>
          {confirming ? null : (
            <>
              <p className="flex items-start gap-2.5 rounded-(--radius-control) bg-(--el-tint-rose) p-(--spacing-control-x-12) text-[13px] leading-normal text-(--el-text-strong)">
                <Trash2 className="mt-px h-4 w-4 shrink-0 text-(--el-danger)" aria-hidden="true" />
                <span data-testid="discard-session-consequence">
                  {summary.hasKeptPlan ? t('backlog') : t('ends')}
                </span>
              </p>
              {summary.holdsWork ? (
                <p
                  data-testid="discard-session-holds"
                  className="flex items-start gap-2.5 rounded-(--radius-control) bg-(--el-surface-soft) p-(--spacing-control-x-12) text-[13px] leading-normal text-(--el-text-strong)"
                >
                  <Link2
                    className="mt-px h-4 w-4 shrink-0 text-(--el-icon-muted)"
                    aria-hidden="true"
                  />
                  <span>{t('holds')}</span>
                </p>
              ) : null}
              {summary.hasKeptPlan ? (
                <p
                  data-testid="discard-session-kept"
                  className="flex items-start gap-2.5 rounded-(--radius-control) bg-(--el-tint-mint) p-(--spacing-control-x-12) text-[13px] leading-normal text-(--el-text-strong)"
                >
                  <ArrowUpRight
                    className="mt-px h-4 w-4 shrink-0 text-(--el-success)"
                    aria-hidden="true"
                  />
                  <span>{t('kept', { title: summary.keptPlanTitle ?? '…' })}</span>
                </p>
              ) : null}
              {failed ? (
                <p
                  role="alert"
                  data-testid="discard-session-error"
                  className="flex items-start gap-1.5 text-[13px] text-(--el-text)"
                >
                  <AlertCircle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--el-danger)"
                    aria-hidden="true"
                  />
                  <span>{t('error')}</span>
                </p>
              ) : null}
            </>
          )}
        </Modal.Body>
        <Modal.Footer className="flex-wrap">
          {/* Keep it first: the safe answer is the first focusable element, so Radix lands focus
              on it when the dialog opens. */}
          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            disabled={confirming}
            data-testid="discard-session-keep"
          >
            {t('keep')}
          </Button>
          <Button
            variant="danger"
            size="sm"
            onClick={() => void onConfirm()}
            loading={confirming}
            data-testid="discard-session-confirm"
          >
            {failed && !confirming ? t('retry') : t('confirm')}
          </Button>
        </Modal.Footer>
      </div>
    </Modal>
  );
}
