'use client';

import { useSyncExternalStore } from 'react';

/** Nothing to subscribe to: the zone only differs between the server and the browser. */
const noSubscription = () => () => {};

/** The app-wide default zone (`i18n/request.ts`), which is all the server can know. */
const SERVER_TIME_ZONE = 'UTC';

/**
 * The viewer's own IANA time zone, to pass as `timeZone` when a moment is printed.
 *
 * next-intl formats in the app-wide UTC default unless a zone is passed. The server cannot
 * know the viewer's zone, so it renders in UTC, hydration renders the same UTC text (the
 * hook's server snapshot, so nothing mismatches), and React then re-renders in the
 * browser's zone.
 */
export function useViewerTimeZone(): string {
  return useSyncExternalStore(
    noSubscription,
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    () => SERVER_TIME_ZONE,
  );
}
