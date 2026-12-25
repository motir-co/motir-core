'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ExternalLink, Globe, RefreshCw } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button, buttonVariants } from '@/components/ui/Button';
import { ErrorState } from '@/components/ui/ErrorState';
import { Spinner } from '@/components/ui/Spinner';
import { AppFrameCard, AppFramePlaceholder, AppFrameState } from './AppFrameCard';

// THE APP FRAME (Story MOTIR-8364 · MOTIR-13276, design MOTIR-13133 §16.5): the running app
// embedded at its own address, with that address, Reload and Open in a new tab.
//
// ⚠️ THE FRAME'S OWN `load` DOES NOT MEAN THE APP ANSWERED. A cross-origin iframe fires
// `load` for the browser's error page too, and never fires `error` for it. So reachability
// comes from a no-cors probe of the same address — it rejects when nothing answers and
// resolves opaque when something does — and the app shows only when BOTH the probe and the
// frame have answered inside one bounded wait.

/** How long the app may take to answer before the frame says it cannot be reached. */
export const APP_FRAME_WAIT_MS = 15_000;

/** What the app may do in the frame: run as itself, but never navigate Motir's own page. */
const SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox';

/** One attempt at showing the app. A new attempt remounts the frame and probes again. */
interface Attempt {
  id: number;
  answered: boolean;
  loaded: boolean;
  failed: boolean;
}

const firstAttempt: Attempt = { id: 0, answered: false, loaded: false, failed: false };

function useAppAttempt(url: string) {
  const [attempt, setAttempt] = useState(firstAttempt);
  const { id, answered, loaded, failed } = attempt;
  const shown = answered && loaded && !failed;

  /** Apply a signal to the attempt it belongs to; a late one from an earlier attempt is dropped. */
  const mark = useCallback((forId: number, change: Partial<Attempt>) => {
    setAttempt((current) => (current.id === forId ? { ...current, ...change } : current));
  }, []);

  useEffect(() => {
    const probe = new AbortController();
    fetch(url, { mode: 'no-cors', cache: 'no-store', signal: probe.signal }).then(
      () => mark(id, { answered: true }),
      () => {
        if (!probe.signal.aborted) mark(id, { failed: true });
      },
    );
    return () => probe.abort();
  }, [url, id, mark]);

  useEffect(() => {
    if (shown || failed) return;
    const timer = setTimeout(() => mark(id, { failed: true }), APP_FRAME_WAIT_MS);
    return () => clearTimeout(timer);
  }, [id, shown, failed, mark]);

  // React attaches no `error` listener to an iframe, and the event does not bubble, so the
  // frame's own error is heard through its ref.
  const attachFrame = useCallback(
    (frame: HTMLIFrameElement | null) => {
      const onError = () => mark(id, { failed: true });
      frame?.addEventListener('error', onError);
      return () => frame?.removeEventListener('error', onError);
    },
    [id, mark],
  );

  return {
    id,
    shown,
    failed,
    onLoad: () => mark(id, { loaded: true }),
    attachFrame,
    restart: () => setAttempt((current) => ({ ...firstAttempt, id: current.id + 1 })),
  };
}

const neverChanges = () => () => {};

/**
 * False in the server's HTML, true once this component is running in the browser. A frame
 * in the HTML would start loading before hydration attached `onLoad`, so a fast app's one
 * `load` would be missed and the app reported unreachable.
 */
function useInBrowser(): boolean {
  return useSyncExternalStore(
    neverChanges,
    () => true,
    () => false,
  );
}

export function AppFrame({ address, edgeToEdge }: { address: string; edgeToEdge?: boolean }) {
  const t = useTranslations('apps.appPage');
  const url = `https://${address}`;
  const { id, shown, failed, attachFrame, onLoad, restart } = useAppAttempt(url);
  const inBrowser = useInBrowser();
  return (
    <AppFrameCard
      label={t('frameRegionName')}
      busy={!shown && !failed}
      edgeToEdge={edgeToEdge}
      bar={<AppFrameBar address={address} url={url} onReload={restart} />}
    >
      {failed ? (
        <AppFrameState>
          <ErrorState
            title={t('unreachable')}
            description={t('unreachableBody', { address })}
            retry={restart}
            retryLabel={t('retry')}
          />
        </AppFrameState>
      ) : (
        <div className="relative flex flex-1 flex-col">
          {shown ? null : (
            <AppFramePlaceholder
              status={
                <>
                  <Spinner size="sm" aria-hidden className="motion-reduce:animate-none" />
                  {t('opening', { address })}
                </>
              }
            />
          )}
          {inBrowser ? (
            <iframe
              key={id}
              ref={attachFrame}
              src={url}
              title={address}
              sandbox={SANDBOX}
              onLoad={onLoad}
              className={
                shown
                  ? 'w-full flex-1 bg-(--el-page-bg)'
                  : 'invisible absolute inset-0 h-full w-full'
              }
            />
          ) : null}
        </div>
      )}
    </AppFrameCard>
  );
}

function AppFrameBar({
  address,
  url,
  onReload,
}: {
  address: string;
  url: string;
  onReload: () => void;
}) {
  const t = useTranslations('apps.appPage');
  return (
    <>
      <p className="flex min-w-0 flex-1 basis-48 items-center gap-1.5 rounded-(--radius-control) bg-(--el-code-bg) px-(--spacing-chip-x) py-(--spacing-chip-y) font-mono text-xs text-(--el-code-text)">
        <Globe aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="sr-only">{t('addressLabel')}</span>
        <span className="truncate">{address}</span>
      </p>
      <Button
        variant="ghost"
        size="sm"
        leftIcon={<RefreshCw className="size-3.5" />}
        onClick={onReload}
      >
        {t('reload')}
      </Button>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className={buttonVariants({ variant: 'ghost', size: 'sm' })}
      >
        {t('openInNewTab')}
        <ExternalLink aria-hidden="true" className="size-3.5" />
      </a>
    </>
  );
}
