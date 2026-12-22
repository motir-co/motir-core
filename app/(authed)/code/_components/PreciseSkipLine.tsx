'use client';

import { useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Check, FolderX, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import type { CodePreciseFailureDTO, CodePreciseSkipDTO } from '@/lib/dto/codeContext';
import { skipFolderAction } from '../_actions';
import { formatCodeTime } from './formatCodeTime';
import { SkippedFoldersDialog } from './SkippedFoldersDialog';

// THE REPOSITORY ROW'S PRECISE-READING LINE (MOTIR-13140 · design MOTIR-13138,
// design/code-context §20, `code-context--precise-skip-folders.mock.html`).
//
// The row's last child, full width (§20.7): `Precise reading · {n} projects are read
// precisely, {m} folders are skipped` and one ghost button that opens the dialog. It
// renders the DTO `lib/codeGraph/preciseSkipState.ts` derived and decides nothing; the
// folders themselves are read when the dialog opens.
//
// ⚠️ THE BUTTON IS A COURTESY, NOT THE GUARD. A reader without `repository:manage` sees
// `View skipped folders`, and the server action refuses a change from them regardless
// (§20.5).

const monoCode = (chunks: ReactNode) => (
  <code className="font-mono text-xs text-(--el-text)">{chunks}</code>
);

/** Panels 6a–6c: a precise run failed on a folder, and the one press that skips it. */
function FailureWarning({
  repoRef,
  failure,
  canManage,
}: {
  repoRef: string;
  failure: CodePreciseFailureDTO;
  canManage: boolean;
}) {
  const t = useTranslations('code.repositories.preciseSkip');
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [failed, setFailed] = useState(false);
  const name = failure.skipName;

  function skip() {
    if (name === null) return;
    setFailed(false);
    startTransition(async () => {
      const result = await skipFolderAction(repoRef, name);
      // The row is server-rendered: a skip re-reads it, and the failure goes with the
      // next index; a refusal stays beside the button and the press repeats (panel 6b).
      if (result.ok) router.refresh();
      else startTransition(() => setFailed(true));
    });
  }

  return (
    <div className="flex basis-full items-start gap-1.5 font-sans text-sm">
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--el-warning)" aria-hidden />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-(--el-warning-text)">{t('failure.title', { root: failure.root })}</p>
        <p className="text-(--el-text-secondary)">
          {t.rich('failure.body', {
            indexer: failure.indexer,
            failedAt: formatCodeTime(failure.failedAt, locale),
            reason: failure.reason,
            message: failure.message,
            code: monoCode,
          })}
        </p>
        {name !== null ? (
          <p className="text-(--el-text-secondary)">{t('failure.hint', { name })}</p>
        ) : (
          <p className="text-(--el-text-secondary)">{t('failure.top')}</p>
        )}
        {name !== null && !canManage ? (
          <p className="text-(--el-text-secondary)">{t('failure.readOnly')}</p>
        ) : null}
        {name !== null && canManage ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              size="sm"
              loading={pending}
              leftIcon={pending ? undefined : <FolderX className="h-3.5 w-3.5" aria-hidden />}
              onClick={skip}
            >
              {pending ? t('failure.skipping') : t('failure.skip', { name })}
            </Button>
            {failed ? (
              <p role="alert" className="text-(--el-warning-text)">
                {t('failure.error', { name })}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function PreciseSkipLine({
  repoRef,
  view,
  canManage,
}: {
  repoRef: string;
  view: CodePreciseSkipDTO;
  canManage: boolean;
}) {
  const t = useTranslations('code.repositories.preciseSkip');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);

  // Panel 8a / 9: one secondary sentence, no button — there is nothing to open or to skip.
  if (view.state === 'unavailable') {
    return (
      <p className="basis-full font-sans text-sm text-(--el-text-secondary)">{t('unavailable')}</p>
    );
  }
  if (view.state === 'no_indexer') {
    return (
      <p className="basis-full font-sans text-sm text-(--el-text-secondary)">{t('noIndexer')}</p>
    );
  }

  const action = canManage ? t('open') : t('openReadOnly');
  return (
    <>
      <div className="flex basis-full flex-wrap items-center gap-x-3 gap-y-1 font-sans text-sm">
        <span className="font-medium text-(--el-text-strong)">{t('label')}</span>
        <span className="text-(--el-text-secondary)">
          {t('projects', { count: view.projectCount })} ·{' '}
          {t('skipped', { count: view.folderCount })}
        </span>
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('openLabel', { action, repo: repoRef })}
          leftIcon={<FolderX className="h-3.5 w-3.5" aria-hidden />}
          onClick={() => setOpen(true)}
        >
          {action}
        </Button>
        {saved ? (
          <p role="status" className="flex items-center gap-1.5 text-(--el-text-secondary)">
            <Check className="h-3.5 w-3.5 text-(--el-success)" aria-hidden />
            {t('saved')}
          </p>
        ) : null}
      </div>
      {view.failure !== null ? (
        <FailureWarning repoRef={repoRef} failure={view.failure} canManage={canManage} />
      ) : null}
      {open ? (
        <SkippedFoldersDialog
          repoRef={repoRef}
          open={open}
          onOpenChange={setOpen}
          onSaved={() => {
            setOpen(false);
            setSaved(true);
            // The line's counts are server-rendered from the status read.
            router.refresh();
          }}
        />
      ) : null}
    </>
  );
}
