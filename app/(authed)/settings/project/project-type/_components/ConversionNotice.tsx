'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CircleCheck, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';
import { convertProjectToRegularAction } from '../../../../_project-actions';

type NoticeState = 'default' | 'pending' | 'error' | 'done';

// THE CONVERSION NOTICE (MOTIR-13096, design notes §15): what changes, then Confirm.
//
// ⚠️ THE DONE STATE REFRESHES NOTHING. The Project type room under this dialog exists
// only for a build-directly project, so a refresh fired on success would answer
// not-found and take the done line with it. Leaving the done state, by any route, is
// what navigates to the regular settings and re-reads the server tree.
//
// Mounted only while open; every opening starts from the default state.
export function ConversionNotice({
  projectId,
  canConvert,
  onCancel,
  onCloseAutoFocus,
}: {
  projectId: string;
  canConvert: boolean;
  onCancel: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useTranslations('settings.projectType.conversionNotice');
  const router = useRouter();
  const [state, setState] = useState<NoticeState>('default');
  // Two presses in one frame both read `default` from state; the ref lets one through.
  const inFlight = useRef(false);

  async function convert() {
    if (!canConvert || inFlight.current) return;
    inFlight.current = true;
    setState('pending');
    try {
      // `already_regular` is done too: a retry after a lost answer finds the work finished.
      await convertProjectToRegularAction(projectId);
      setState('done');
    } catch {
      setState('error');
    } finally {
      inFlight.current = false;
    }
  }

  function leave() {
    router.push(PROJECT_SETTINGS_ROOT);
    router.refresh();
  }

  function dismiss() {
    if (state === 'pending') return;
    if (state === 'done') leave();
    else onCancel();
  }

  if (state === 'done') {
    return (
      <Modal open onOpenChange={dismiss} size="lg" srTitle={t('title')}>
        <Modal.Body>
          <p
            role="status"
            className="flex items-center gap-2 font-serif text-xl font-semibold text-(--el-text)"
          >
            <CircleCheck className="h-5 w-5 shrink-0 text-(--el-success)" aria-hidden="true" />
            {t('done')}
          </p>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="primary" onClick={leave}>
            {t('goToSettings')}
          </Button>
        </Modal.Footer>
      </Modal>
    );
  }

  const pending = state === 'pending';
  return (
    <Modal
      open
      onOpenChange={dismiss}
      size="lg"
      title={t('title')}
      description={t('lede')}
      hideClose={pending}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <Modal.Body>
        <ul className="flex list-disc flex-col gap-2 pl-5 font-sans text-sm text-(--el-text) marker:text-(--el-text-secondary)">
          <li>{t('consequence1')}</li>
          <li>{t('consequence2')}</li>
          <li>{t('consequence3')}</li>
          <li>{t('consequence4')}</li>
          <li>{t('consequence5')}</li>
        </ul>
        {state === 'error' ? (
          <p
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-(--radius-card) border border-(--el-danger) bg-(--el-danger-surface) p-(--spacing-card-padding-12) font-sans text-sm text-(--el-text)"
          >
            <TriangleAlert
              className="mt-0.5 h-4 w-4 shrink-0 text-(--el-danger-on-surface)"
              aria-hidden="true"
            />
            {t('error')}
          </p>
        ) : null}
      </Modal.Body>
      <Modal.Footer>
        {state === 'error' ? (
          <Button variant="secondary" onClick={() => void convert()}>
            {t('retry')}
          </Button>
        ) : null}
        <Button variant="ghost" disabled={pending} onClick={onCancel}>
          {t('cancel')}
        </Button>
        {state === 'error' ? null : (
          <Button variant="primary" loading={pending} onClick={() => void convert()}>
            {pending ? t('pending') : t('confirm')}
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
}
