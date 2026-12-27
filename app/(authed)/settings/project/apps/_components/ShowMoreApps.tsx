'use client';

import { useCallback, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { AppsList } from '@/components/hosting/AppsList';
import { Button } from '@/components/ui/Button';
import type { AppsRoomPageDto, AppsRoomRowDto } from '@/lib/dto/appsRoom';

// The Show more apps island (Story MOTIR-13080 · MOTIR-13362, design MOTIR-13079
// panels 6 and 7): the Apps room's list a page at a time, never unbounded. The
// server section hands it the first page; choosing Show more apps fetches the next
// one from the list route and appends it under the rows already drawn, without a
// page reload.
//
// It owns the rows it has gathered and the cursor for the next page, and renders
// the room's own `AppsList` over them, so an appended row is the same markup as a
// first-page row. The control is drawn only while the read says another page
// exists.
//
// A page that fails to load says so beside the list, in the room's read-error
// words. The rows already drawn stay, and the control stays usable: nothing that
// was read is thrown away, and a failed page never reads as "no more apps".

/** `rows` followed by the rows of `more` it does not hold yet, so no app is ever drawn twice. */
function appendPage(rows: AppsRoomRowDto[], more: AppsRoomRowDto[]): AppsRoomRowDto[] {
  const seen = new Set(rows.map((row) => row.id));
  const merged = [...rows];
  for (const row of more) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged;
}

/** The route's answer as a page, or a throw when it is not one: a wrong body is a failed read. */
function readPage(body: unknown): AppsRoomPageDto {
  const page = body as Partial<AppsRoomPageDto> | null;
  const cursorIsValid = page?.nextCursor === null || typeof page?.nextCursor === 'string';
  if (!page || !Array.isArray(page.apps) || !cursorIsValid) throw new Error('not an apps page');
  return page as AppsRoomPageDto;
}

export function ShowMoreApps({
  projectKey,
  initialPage,
}: {
  projectKey: string;
  /** The first page, as the room's server read answered it. It is never fetched again. */
  initialPage: AppsRoomPageDto;
}) {
  const t = useTranslations('settings.apps');
  const [rows, setRows] = useState(initialPage.apps);
  const [cursor, setCursor] = useState(initialPage.nextCursor);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  // A second press while a page is in flight must not fetch the same page twice;
  // a ref closes the gap between the press and the re-render that disables the control.
  const inFlight = useRef(false);

  const showMore = useCallback(async () => {
    if (cursor === null || inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectKey)}/apps?cursor=${encodeURIComponent(cursor)}`,
        { headers: { accept: 'application/json' } },
      );
      if (!res.ok) throw new Error(`apps page ${res.status}`);
      const page = readPage(await res.json());
      setRows((current) => appendPage(current, page.apps));
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [cursor, projectKey]);

  return (
    <div className="flex flex-col gap-3">
      <AppsList apps={rows} />
      {failed ? (
        <p
          role="alert"
          data-testid="apps-show-more-error"
          className="font-sans text-sm text-(--el-text-secondary)"
        >
          {t('error.body')}
        </p>
      ) : null}
      {cursor !== null ? (
        <div className="flex justify-center">
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            onClick={() => void showMore()}
            data-testid="apps-show-more"
          >
            {t('showMore')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
