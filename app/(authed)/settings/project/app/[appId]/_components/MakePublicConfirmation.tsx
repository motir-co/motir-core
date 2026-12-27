'use client';

import { useRef } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';

// The MAKE-PUBLIC CONFIRMATION (Story MOTIR-9817 · MOTIR-13610, design
// `design/build-directly/design-notes.md` §17.7, Panel 16): stands between choosing Public
// and storing it. The dialog itself traps focus and closes on Escape; it opens on Cancel,
// the safe action. Every way out but Make public is a cancel, and none is taken while the
// change is being saved.
export function MakePublicConfirmation({
  open,
  saving,
  address,
  onCancel,
  onConfirm,
  onClosed,
}: {
  open: boolean;
  saving: boolean;
  /** The app's address, without a scheme. */
  address: string;
  onCancel: () => void;
  onConfirm: () => void;
  /** The dialog has gone: put the focus back in the setting. */
  onClosed: () => void;
}) {
  const t = useTranslations('settings.appSurface.access.confirm');
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) onCancel();
      }}
      title={t('title')}
      description={t('body', { address })}
      size="md"
      hideClose
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancel.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        onClosed();
      }}
    >
      <Modal.Footer className="mt-0 border-t-0 pt-0">
        <Button ref={cancel} variant="secondary" size="sm" disabled={saving} onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button variant="primary" size="sm" loading={saving} onClick={onConfirm}>
          {t(saving ? 'makingPublic' : 'makePublic')}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
