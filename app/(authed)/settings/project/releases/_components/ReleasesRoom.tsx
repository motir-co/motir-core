'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CalendarRange, Plus } from 'lucide-react';
import { SettingsPaneFrame } from '@/components/settings/SettingsPaneFrame';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { Pill } from '@/components/ui/Pill';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import { releasesClient } from '@/lib/releases/client';
import { DeleteReleaseDialog } from './DeleteReleaseDialog';
import { ReleaseFormDialog } from './ReleaseFormDialog';
import { ReleaseList } from './ReleaseList';

// The Releases room (Story MOTIR-7138 · MOTIR-13855), per
// `design/settings/releases.mock.html` (`design/settings/design-notes.md` § Releases room).
//
// A client island over the releases API, reached only through `releasesClient`. Its three
// read outcomes are three different answers: in flight, read (with no release or with
// some) and failed. Only a successful read may say there is no release. After a successful
// write the room reads the releases again and only then lets go of the dialog.

type Load =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'ready'; releases: ProjectReleaseDto[] };
type Dialog =
  | { kind: 'form'; release: ProjectReleaseDto | null }
  | { kind: 'delete'; release: ProjectReleaseDto }
  | null;

export function ReleasesRoom({
  projectKey,
  canChange,
}: {
  projectKey: string;
  /** The actor holds the room's write key. */
  canChange: boolean;
}) {
  const t = useTranslations('settings.releases');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [retrying, setRetrying] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  // The newest read wins, so a slow answer never lands over a later one.
  const readRef = useRef(0);
  const roomRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const open = (next: NonNullable<Dialog>) => {
    openerRef.current = document.activeElement as HTMLElement | null;
    setDialog(next);
  };
  // No dialog here has a Radix trigger, so the room returns the focus itself: to the
  // control that opened it, or to the room when that control went with its release.
  const returnFocus = (event: Event) => {
    event.preventDefault();
    const opener = openerRef.current;
    (opener?.isConnected ? opener : roomRef.current)?.focus();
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

  if (load.state === 'loading') return <SettingsPaneFrame />;
  if (load.state === 'failed') {
    return (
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
    );
  }

  const { releases } = load;
  const create = (
    <Button
      size="sm"
      leftIcon={<Plus className="size-4" aria-hidden />}
      onClick={() => open({ kind: 'form', release: null })}
    >
      {t('create')}
    </Button>
  );

  return (
    <div
      ref={roomRef}
      tabIndex={-1}
      className="flex flex-col gap-4 focus:outline-none"
      data-testid="releases-room"
    >
      {canChange ? (
        releases.length > 0 ? (
          <div className="flex justify-end">{create}</div>
        ) : null
      ) : (
        <div className="flex flex-wrap items-center gap-2.5">
          <Pill tone="neutral">{t('readOnly')}</Pill>
          <p className="m-0 text-xs text-(--el-text-secondary)">{t('readOnlyNote')}</p>
        </div>
      )}

      {releases.length === 0 ? (
        <EmptyState
          data-testid="releases-empty"
          icon={<CalendarRange className="h-12 w-12" aria-hidden />}
          title={t('empty.title')}
          description={t('empty.body')}
          action={canChange ? create : undefined}
        />
      ) : (
        <ReleaseList
          releases={releases}
          canChange={canChange}
          onEdit={(release) => open({ kind: 'form', release })}
          onDelete={(release) => open({ kind: 'delete', release })}
        />
      )}

      {dialog?.kind === 'form' ? (
        <ReleaseFormDialog
          projectKey={projectKey}
          release={dialog.release}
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
