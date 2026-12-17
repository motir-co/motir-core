'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { revokeSelfServeKeyAction, type RevokeSelfServeKeyResult } from '../../keysActions';
import { Notice } from '../Notice';

// REVOKE ONE KEY, BEHIND A CONFIRMATION (MOTIR-12941 · design/api-keys P15). The row's
// control opens this dialog; cancelling calls nothing; confirming calls the revoke
// action ONCE with the row's key id and — on success — refreshes the server-rendered
// list, which is the authoritative row. A refusal is worded plainly and leaves the
// row exactly as it was.

type Failure = Extract<RevokeSelfServeKeyResult, { ok: false }>['code'];

export function RevokeKeyDialog({
  keyId,
  name,
  canRevoke,
}: {
  keyId: number;
  name: string;
  /** Whether the viewer holds the billing right revoking asks for (the page gates it too). */
  canRevoke: boolean;
}) {
  const t = useTranslations('apiKeys.keys.revoke');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  function close() {
    if (pending) return;
    setOpen(false);
    setFailure(null);
  }

  async function confirm() {
    if (!canRevoke || pending) return;
    setPending(true);
    setFailure(null);
    try {
      const result = await revokeSelfServeKeyAction(keyId);
      if (result.ok) {
        setOpen(false);
        router.refresh();
      } else {
        setFailure(result.code);
        // A suspension the page did not know about: re-render it as the notice.
        if (result.code === 'suspended') router.refresh();
      }
    } catch {
      setFailure('failed');
    }
    setPending(false);
  }

  const message =
    failure === null
      ? null
      : failure === 'forbidden'
        ? t('errForbidden')
        : failure === 'suspended'
          ? t('errSuspended')
          : failure === 'not_found'
            ? t('errNotFound')
            : failure === 'not_available'
              ? t('errNotAvailable')
              : t('errFailed');

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={!canRevoke}
        aria-label={t('rowAria', { name })}
        onClick={() => setOpen(true)}
      >
        {t('row')}
      </Button>
      <Modal
        open={open}
        onOpenChange={(next) => (!next ? close() : undefined)}
        title={t('title', { name })}
        role="alertdialog"
        size="md"
      >
        <div className="flex flex-col gap-3 font-sans text-sm text-(--el-text)">
          <p>{t('body')}</p>
          {message ? (
            <Notice
              tone="rose"
              role="alert"
              testId="revoke-failure"
              icon={<TriangleAlert className="h-4 w-4" />}
            >
              {message}
            </Notice>
          ) : null}
          <Modal.Footer>
            <Button type="button" variant="secondary" disabled={pending} onClick={close}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              loading={pending}
              disabled={!canRevoke}
              onClick={() => void confirm()}
            >
              {pending ? t('pending') : t('confirm')}
            </Button>
          </Modal.Footer>
        </div>
      </Modal>
    </>
  );
}
