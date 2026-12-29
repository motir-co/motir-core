'use client';

import { useId, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import type { ChangeHistoryEntryDTO, ChangeHistoryPageDTO } from '@/lib/dto/directChange';
import { readBuildHistoryPageAction } from '../../_actions';
import { ActionFailedAlert } from '../../_components/ActionFailedAlert';

// THE CHANGE HISTORY (Story MOTIR-9816 · MOTIR-13586; design/build-directly § 17): the
// first build and every change asked for, newest first, as full-width rows divided by
// hairlines. Each entry says who asked, what, when, how it ended and what it cost.
//
// ⚠️ AN OUTCOME IS THE READ'S WORD. A change reads Change live only once its deploy is
// online; while it runs or goes online the read answers no outcome and the row shows none.

type Outcome = {
  key: 'buildLive' | 'changeLive' | 'failed' | 'refused' | 'stopped';
  severity: PillSeverity;
};
type PillSeverity = 'success' | 'danger' | 'warning' | 'info';

/** The label an entry carries; null while a change has not ended. */
export function outcomeOf(entry: ChangeHistoryEntryDTO): Outcome | null {
  if (entry.kind === 'build') return { key: 'buildLive', severity: 'success' };
  switch (entry.outcome) {
    case 'live':
      return { key: 'changeLive', severity: 'success' };
    case 'failed':
      return { key: 'failed', severity: 'danger' };
    case 'refused':
      return { key: 'refused', severity: 'info' };
    case 'stopped_for_no_credit':
    case 'stopped':
      return { key: 'stopped', severity: 'warning' };
    default:
      return null;
  }
}

function HistoryEntry({ entry }: { entry: ChangeHistoryEntryDTO }) {
  const t = useTranslations('apps.history');
  const format = useFormatter();
  const outcome = outcomeOf(entry);
  const at = new Date(entry.at);
  return (
    <li
      data-entry={entry.kind}
      className="flex flex-col gap-1 border-b border-(--el-border-soft) py-4 sm:flex-row sm:items-start sm:gap-4"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {entry.changeText ? (
          <p className="text-sm break-words whitespace-pre-wrap text-(--el-text)">
            {entry.changeText}
          </p>
        ) : null}
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-(--el-text-secondary)">
          {entry.requestedByName ? <span data-who>{entry.requestedByName}</span> : null}
          <time dateTime={at.toISOString()}>
            {format.dateTime(at, { dateStyle: 'medium', timeStyle: 'short' })}
          </time>
          {entry.creditsSpent !== null ? (
            <span data-credits>{t('credits', { count: entry.creditsSpent })}</span>
          ) : null}
        </p>
      </div>
      {outcome ? (
        <Pill severity={outcome.severity} className="shrink-0 self-start">
          {t(`outcome.${outcome.key}`)}
        </Pill>
      ) : null}
    </li>
  );
}

export function ChangeHistoryList({ first }: { first: ChangeHistoryPageDTO }) {
  const t = useTranslations('apps.history');
  const labelId = useId();
  const [entries, setEntries] = useState(first.entries);
  const [cursor, setCursor] = useState(first.hasMore ? first.nextCursor : null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // Orders the presses, so an answer a newer press overtook is dropped.
  const presses = useRef(0);

  const showMore = () => {
    if (pending || cursor === null) return;
    const press = ++presses.current;
    setPending(true);
    setFailed(false);
    readBuildHistoryPageAction(cursor)
      .then((answer) => {
        if (press !== presses.current) return;
        if (!answer.ok) return setFailed(true);
        const { page } = answer;
        setEntries((shown) => {
          const have = new Set(shown.map((entry) => `${entry.kind}:${entry.id}`));
          return [...shown, ...page.entries.filter((e) => !have.has(`${e.kind}:${e.id}`))];
        });
        setCursor(page.hasMore ? page.nextCursor : null);
      })
      .catch(() => {
        if (press === presses.current) setFailed(true);
      })
      .finally(() => {
        if (press === presses.current) setPending(false);
      });
  };

  const onlyTheBuild = entries.length === 1 && entries[0]!.kind === 'build' && cursor === null;
  return (
    <section aria-labelledby={labelId} data-testid="change-history" className="flex flex-col gap-4">
      <h2 id={labelId} className="sr-only">
        {t('listLabel')}
      </h2>
      {entries.length === 0 ? (
        <p data-testid="change-history-empty" className="text-sm text-(--el-text-secondary)">
          {t('empty')}
        </p>
      ) : (
        <ul className="flex flex-col border-t border-(--el-border-soft)">
          {entries.map((entry) => (
            <HistoryEntry key={`${entry.kind}:${entry.id}`} entry={entry} />
          ))}
        </ul>
      )}
      {onlyTheBuild ? (
        <p className="text-sm text-(--el-text-secondary)">{t('emptyChanges')}</p>
      ) : null}
      {failed ? (
        <ActionFailedAlert
          message={t('loadError.title')}
          retryLabel={t('loadError.retry')}
          onRetry={showMore}
        />
      ) : null}
      {cursor !== null && !failed ? (
        <Button
          variant="secondary"
          size="sm"
          className="self-start"
          loading={pending}
          disabled={pending}
          onClick={showMore}
        >
          {t('showMore')}
        </Button>
      ) : null}
      {cursor === null && entries.length > 1 ? (
        <p className="text-sm text-(--el-text-secondary)">{t('endOfList')}</p>
      ) : null}
    </section>
  );
}
