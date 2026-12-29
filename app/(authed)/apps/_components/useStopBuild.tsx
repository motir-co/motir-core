'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import type { BuildProgressState } from '@/lib/dto/buildProgress';
import type { ChangeRunState } from '@/lib/dto/changeRun';
import { ActionFailedAlert } from './ActionFailedAlert';
import { askJob } from './askJob';
import { PendingButton } from './PendingButton';

// STOP BUILD (Story MOTIR-13273 · MOTIR-13752; design/build-directly § 4 and § 22): one
// control, one confirmation and one request, for a first build's header and for a change's
// own turn. The surface places the two pieces, so neither can drift from the other.
//
// ⚠️ NOTHING HERE SAYS THE BUILD STOPPED. A stop takes effect at the end of the stage the
// build is on, so an accepted request closes the dialog and the reading says the rest.

const STOPPABLE: readonly (BuildProgressState | ChangeRunState)[] = [
  'queued',
  'running',
  'stalled',
];

interface Asking {
  jobId: string | null;
  open: boolean;
  pending: boolean;
  /** How many asks in a row did not go through; the alert is drawn afresh for each. */
  failures: number;
}

const idle = (jobId: string | null): Asking => ({
  jobId,
  open: false,
  pending: false,
  failures: 0,
});

export interface StopBuild {
  /** The control and its dialog; null while the job takes no stop from this reader. */
  control: ReactNode;
  /** Said under the control when a stop did not go through; null otherwise. */
  alert: ReactNode;
}

export function useStopBuild({
  jobId,
  state,
  canDeploy,
}: {
  jobId: string | null;
  /** The reading's own state, never the page's phase. */
  state: BuildProgressState | ChangeRunState | null;
  canDeploy: boolean;
}): StopBuild {
  const t = useTranslations('apps.stop');
  const controlRef = useRef<HTMLButtonElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const [stored, setStored] = useState(() => idle(jobId));
  const offered = canDeploy && jobId !== null && state !== null && STOPPABLE.includes(state);
  // What was asked of another job, or of this one before it paused, is not asked now.
  const stale =
    stored.jobId !== jobId || (!offered && (stored.open || stored.pending || stored.failures > 0));
  if (stale) setStored(idle(jobId));
  const { open, pending, failures } = stale ? idle(jobId) : stored;

  // A retry that went through takes its own button away, so focus goes back to the control.
  const returnFocus = useRef(false);
  useEffect(() => {
    if (pending || !returnFocus.current) return;
    returnFocus.current = false;
    controlRef.current?.focus();
  }, [pending]);

  if (!offered) return { control: null, alert: null };

  const ask = () => {
    if (pending) return;
    const retried = !open;
    setStored((now) => ({ ...now, pending: true }));
    void askJob(jobId, 'stop').then((accepted) => {
      returnFocus.current = accepted && retried;
      setStored((now) =>
        now.jobId === jobId && now.pending
          ? { ...idle(jobId), failures: accepted ? 0 : now.failures + 1 }
          : now,
      );
    });
  };
  const setOpen = (next: boolean) => {
    if (!pending) setStored((now) => ({ ...now, open: next }));
  };

  return {
    control: (
      <>
        <PendingButton
          ref={controlRef}
          variant="secondary"
          size="sm"
          className="shrink-0"
          pending={pending && !open}
          onClick={() => setOpen(true)}
        >
          {t('label')}
        </PendingButton>
        <Modal
          open={open}
          onOpenChange={setOpen}
          size="md"
          title={t('confirmTitle')}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const retry = alertRef.current?.querySelector('button');
            (retry ?? controlRef.current)?.focus();
          }}
        >
          <Modal.Body>
            <p className="text-sm text-(--el-text-secondary)">{t('confirmBody')}</p>
          </Modal.Body>
          <Modal.Footer>
            <Button autoFocus variant="ghost" disabled={pending} onClick={() => setOpen(false)}>
              {t('cancel')}
            </Button>
            <PendingButton variant="danger" pending={pending} onClick={ask}>
              {t('confirmAction')}
            </PendingButton>
          </Modal.Footer>
        </Modal>
      </>
    ),
    alert:
      failures > 0 ? (
        <div ref={alertRef} className="w-full">
          <ActionFailedAlert
            key={failures}
            message={t('actionFailed')}
            retryLabel={t('retry')}
            onRetry={ask}
          />
        </div>
      ) : null,
  };
}
