'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { PackageCheck, Plus } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import { releasesClient } from '@/lib/releases/client';
import { DeleteReleaseDialog } from './DeleteReleaseDialog';
import { ReleaseFormDialog } from './ReleaseFormDialog';
import { ReleaseList } from './ReleaseList';
import { ReleaseListFrame } from './ReleaseListFrame';

// The Releases page (Story MOTIR-7138 · MOTIR-13855), per
// `design/releases/releases.mock.html` (`design/releases/design-notes.md`).
//
// A client island over the releases API, reached only through `releasesClient`. The
// header is real from the first paint; the list under it has three read outcomes that
// are three different answers: in flight, read (with no release or with some) and failed.
// Only a successful read may say there is no release. After a successful write the page
// reads the releases again and only then lets go of the dialog.

type Load =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'ready'; releases: ProjectReleaseDto[] };
type Dialog =
  | { kind: 'form'; release: ProjectReleaseDto | null }
  | { kind: 'delete'; release: ProjectReleaseDto }
  | null;

export function ReleasesPageView({
  projectKey,
  projectId,
  canChange,
  canEditCards,
}: {
  projectKey: string;
  projectId: string;
  /** The actor holds `project:administer`, which changing a release takes. */
  canChange: boolean;
  /** And `work_item:edit`, which bringing cards into a new one takes (MOTIR-13916). */
  canEditCards: boolean;
}) {
  const t = useTranslations('releases');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [retrying, setRetrying] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  // The newest read wins, so a slow answer never lands over a later one.
  const readRef = useRef(0);
  const pageRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  // The control itself, not `document.activeElement`: Safari leaves a clicked button unfocused.
  const open = (next: NonNullable<Dialog>, opener: HTMLElement) => {
    openerRef.current = opener;
    setDialog(next);
  };
  // No dialog here has a Radix trigger, so the room returns the focus itself: to the
  // control that opened it, or to the page when that control went with its release.
  const returnFocus = (event: Event) => {
    event.preventDefault();
    const opener = openerRef.current;
    (opener?.isConnected ? opener : pageRef.current)?.focus();
  };

  const read = useCallback(async () => {
    const mine = ++readRef.current;
    const result = await releasesClient.list(projectKey);
    if (mine !== readRef.current) return;
    setLoad(result.ok ? { state: 'ready', releases: result.data } : { state: 'failed' });
  }, [projectKey]);

  useEffect(() => {
    void read();
    return () => {
      readRef.current += 1;
    };
  }, [read]);

  return (
    <div
      ref={pageRef}
      tabIndex={-1}
      className="flex flex-col gap-6 focus:outline-none"
      data-testid="releases-page"
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="font-serif text-2xl font-semibold text-(--el-text)">{t('title')}</h1>
          <p className="mt-1 text-sm text-(--el-text-secondary)">{t('pageDescription')}</p>
        </div>
        {canChange ? (
          <Button
            leftIcon={<Plus className="size-4" aria-hidden />}
            onClick={(event) => open({ kind: 'form', release: null }, event.currentTarget)}
          >
            {t('create')}
          </Button>
        ) : null}
      </header>

      {load.state === 'loading' ? (
        <ReleaseListFrame />
      ) : load.state === 'failed' ? (
        <ErrorState
          data-testid="releases-load-error"
          title={t('readError.title')}
          description={t('readError.body')}
          retry={() => {
            setRetrying(true);
            void read().finally(() => setRetrying(false));
          }}
          retryLabel={t('readError.retry')}
          retryPending={retrying}
        />
      ) : load.releases.length === 0 ? (
        <EmptyState
          data-testid="releases-empty"
          icon={<PackageCheck className="h-12 w-12" aria-hidden />}
          title={t('empty.title')}
          description={t('empty.body')}
        />
      ) : (
        <ReleaseList
          releases={load.releases}
          canChange={canChange}
          onEdit={(release, opener) => open({ kind: 'form', release }, opener)}
          onDelete={(release, opener) => open({ kind: 'delete', release }, opener)}
        />
      )}

      {dialog?.kind === 'form' ? (
        <ReleaseFormDialog
          projectKey={projectKey}
          release={dialog.release}
          addWork={
            canEditCards
              ? { projectId, releases: load.state === 'ready' ? load.releases : null }
              : null
          }
          onSaved={read}
          onClose={() => setDialog(null)}
          onCloseAutoFocus={returnFocus}
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <DeleteReleaseDialog
          projectKey={projectKey}
          release={dialog.release}
          onDeleted={read}
          onClose={() => setDialog(null)}
          onCloseAutoFocus={returnFocus}
        />
      ) : null}
    </div>
  );
}
