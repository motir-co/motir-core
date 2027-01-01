'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import { releasesClient, type ReleaseRefusal } from '@/lib/releases/client';
import { WriteNotice } from './RoomNotices';

// Deleting asks first (Story MOTIR-7138 · MOTIR-13855). The server refuses it once the
// release has gone out, and that answer is drawn in the same place: the confirm button
// goes, because the same attempt is refused again, and Cancel stays.

export function DeleteReleaseDialog({
  projectKey,
  release,
  onDeleted,
  onClose,
  onCloseAutoFocus,
}: {
  projectKey: string;
  release: ProjectReleaseDto;
  onDeleted: () => Promise<void>;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useTranslations('settings.releases');
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<ReleaseRefusal | null>(null);

  const remove = async () => {
    setRefusal(null);
    setPending(true);
    const result = await releasesClient.remove(projectKey, release.id);
    if (!result.ok) {
      setRefusal(result.refusal);
      setPending(false);
      return;
    }
    await onDeleted();
    onClose();
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      title={t('delete.title', { version: release.version })}
      description={t('delete.body')}
      role="alertdialog"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {refusal ? (
        <Modal.Body>
          <WriteNotice
            refusal={refusal}
            failedMessage={t('delete.failed')}
            onRetry={() => void remove()}
          />
        </Modal.Body>
      ) : null}
      <Modal.Footer>
        <Button variant="secondary" disabled={pending} onClick={onClose}>
          {t('form.cancel')}
        </Button>
        {refusal ? null : (
          <Button variant="danger" loading={pending} onClick={() => void remove()}>
            {t('delete.confirm')}
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
}
