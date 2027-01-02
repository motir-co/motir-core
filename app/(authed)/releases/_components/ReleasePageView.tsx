'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ArrowLeft, PackageCheck } from 'lucide-react';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import type { ReleasePageDto } from '@/lib/dto/releases';
import { releasesClient } from '@/lib/releases/client';
import { ReleaseCards, type CardsState } from './ReleaseCards';
import { ReleaseFacts } from './ReleaseFacts';
import { ReleasePageFrame } from './ReleasePageFrame';
import { ReleaseProgress } from './ReleaseProgress';

// A release's own page (Story MOTIR-7139 · MOTIR-13921), per
// `design/releases/releases--read-and-delete.mock.html` panels 2 to 5.
//
// A client island over one read, which answers the release, its progress and one page of
// its cards together. The server has already decided that the release is there. The first
// read draws the whole page or fails whole; after that only the card list arrives or
// fails, and what is above it stays. Nothing here changes anything.

export function ReleasePageView({
  projectKey,
  releaseId,
  startPage,
}: {
  projectKey: string;
  releaseId: string;
  /** From the address, so coming back from a card shows the page it was on. */
  startPage: number;
}) {
  const t = useTranslations('releases');
  const router = useRouter();
  const [data, setData] = useState<ReleasePageDto | null>(null);
  const [asked, setAsked] = useState(startPage);
  const [state, setState] = useState<CardsState>('reading');
  const [retrying, setRetrying] = useState(false);
  // The newest read wins, so a slow page never lands over the one asked for after it.
  const readRef = useRef(0);

  const read = useCallback(
    async (page: number) => {
      const mine = ++readRef.current;
      const result = await releasesClient.read(projectKey, releaseId, page);
      if (mine !== readRef.current) return;
      if (result.ok) {
        setData(result.data);
        setAsked(result.data.page);
        setState('ready');
      } else {
        setState('failed');
        // Deleted, or no longer for this person: the server has the page that says so.
        if (result.refusal.kind === 'refused') router.refresh();
      }
    },
    [projectKey, releaseId, router],
  );

  useEffect(() => {
    void read(startPage);
    return () => {
      readRef.current += 1;
    };
    // The address is where the page starts. Paging writes it, and never reads it back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read]);

  const open = (page: number) => {
    setAsked(page);
    setState('reading');
    const { pathname } = window.location;
    window.history.replaceState(null, '', page === 1 ? pathname : `${pathname}?page=${page}`);
    void read(page);
  };
  const tryAgain = () => {
    setRetrying(true);
    void read(asked).finally(() => setRetrying(false));
  };

  return (
    <div className="flex flex-col gap-6" data-testid="release-page">
      <Link
        href="/releases"
        className="inline-flex w-fit items-center gap-1.5 rounded-(--radius-control) text-sm text-(--el-link) hover:text-(--el-link-pressed) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
      >
        <ArrowLeft className="size-4" aria-hidden />
        {t('page.back')}
      </Link>

      {data ? (
        <>
          <ReleaseFacts release={data.release} />
          {data.progress.cards === 0 ? (
            <EmptyState
              icon={<PackageCheck className="h-12 w-12" aria-hidden />}
              title={t(data.release.open ? 'page.emptyOpen' : 'page.empty')}
              description={data.release.open ? t('page.emptyOpenBody') : undefined}
            />
          ) : (
            <>
              <ReleaseProgress progress={data.progress} />
              <ReleaseCards
                release={data.release}
                groups={data.groups}
                pager={{ total: data.progress.cards, page: asked, pageSize: data.pageSize }}
                state={state}
                retrying={retrying}
                onPage={open}
                onRetry={tryAgain}
              />
            </>
          )}
        </>
      ) : state === 'failed' ? (
        <ErrorState
          title={t('page.readError')}
          description={t('page.readErrorBody')}
          retry={tryAgain}
          retryLabel={t('readError.retry')}
          retryPending={retrying}
        />
      ) : (
        <ReleasePageFrame />
      )}
    </div>
  );
}
