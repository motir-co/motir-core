'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import {
  CircleCheck,
  Clock,
  ExternalLink,
  OctagonAlert,
  RefreshCw,
  Siren,
  TriangleAlert,
} from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import type {
  CapacityRaisedAlertWireDTO,
  PlatformAlarmWireDTO,
  PlatformPastAlarmsDTO,
} from '@/lib/dto/platformAlarms';
import { ALARM_REMINDER_INTERVAL_MS } from '@/lib/platformAlarms/vocabulary';
import { wordAlarm, wordDuration, type AlarmTranslate } from '@/lib/platformAlarms/present';
import { PAST_WINDOW } from '@/lib/platformAlarms/paging';

/**
 * THE ALARMS PAGE'S BODY (MOTIR-13116, design MOTIR-13114,
 * `platform-admin/design-notes.md` § _AMENDMENT 2026-12-21 — Alarms_,
 * `console--alarms.mock.html`): what is firing now, then what ended.
 *
 * ⚠️ AN UNREAD LIST NEVER READS AS AN ALL-CLEAR. `view === null` is a read that
 * failed: it draws the error and "Not read", never "No alarm is firing".
 *
 * ⚠️ AN ALARM WITHOUT WORDS IS SHOWN, NOT DROPPED: its raw name is the title and
 * its reason is printed verbatim.
 *
 * Read-only. The one interactive thing is paging the past list, which appends the
 * next window and keeps the rows already loaded.
 */

export interface AlarmsBoardView {
  current: PlatformAlarmWireDTO[];
  past: PlatformAlarmWireDTO[];
  pastTotal: number;
  nextCursor: string | null;
  capacityRaised: CapacityRaisedAlertWireDTO[];
}

export interface AlarmsBoardProps {
  /** `null` when the read failed. */
  view: AlarmsBoardView | null;
  /** The alarm a notification opened — its row is ringed. */
  focusId: string | null;
  /** When the page was read, ISO. "Has lasted" is measured to it. */
  readAt: string;
}

const GLYPH = 'h-3 w-3 shrink-0';

export function AlarmsBoard({ view, focusId, readAt }: AlarmsBoardProps) {
  const t = useTranslations('platformAdmin.alarms');
  const format = useFormatter();
  const router = useRouter();
  const now = new Date(readAt);

  const readTime = format.dateTime(now, {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <SummaryPill view={view} />
        <p className="flex items-center gap-1 font-sans text-xs text-(--el-text-secondary)">
          <RefreshCw aria-hidden className={GLYPH} />
          {t('readAt', { time: readTime })}
        </p>
      </div>
      {view === null ? (
        <Card data-testid="alarms-error">
          <div role="alert" className="flex flex-col items-center gap-2 py-6 text-center">
            <span
              aria-hidden
              className="inline-flex h-11 w-11 items-center justify-center rounded-(--radius-card) bg-(--el-tint-rose) text-(--el-danger)"
            >
              <TriangleAlert className="h-5 w-5" />
            </span>
            <h2 className="font-sans text-sm font-semibold text-(--el-text)">{t('error.title')}</h2>
            <p className="max-w-prose font-sans text-sm text-(--el-text-secondary)">
              {t('error.body')}
            </p>
            <Button variant="secondary" size="sm" onClick={() => router.refresh()}>
              {t('error.retry')}
            </Button>
          </div>
        </Card>
      ) : view.current.length === 0 && view.pastTotal === 0 ? (
        <Card data-testid="alarms-none-recorded">
          <StateBody icon={<Siren className="h-5 w-5" />} title={t('empty.noRecord.title')}>
            {t('empty.noRecord.body')}
          </StateBody>
        </Card>
      ) : (
        <>
          {view.current.length > 0 ? (
            <FiringCard view={view} focusId={focusId} now={now} />
          ) : (
            <AllClearCard last={view.past[0]} />
          )}
          <PastCard view={view} focusId={focusId} />
        </>
      )}
    </div>
  );
}

function SummaryPill({ view }: { view: AlarmsBoardView | null }) {
  const t = useTranslations('platformAdmin.alarms');
  if (view === null) return <Pill tone="awaiting">{t('summary.unread')}</Pill>;
  if (view.current.length > 0) {
    return <Pill severity="danger">{t('summary.firing', { count: view.current.length })}</Pill>;
  }
  return view.pastTotal === 0 ? (
    <Pill tone="neutral">{t('summary.noRecord')}</Pill>
  ) : (
    <Pill severity="success">{t('summary.none')}</Pill>
  );
}

function CardHead({
  icon,
  title,
  subtitle,
  pills,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  pills?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden
          className="inline-flex h-(--height-control-32) w-8 shrink-0 items-center justify-center rounded-(--radius-control) bg-(--el-tint-lavender) text-(--el-text-strong)"
        >
          {icon}
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="font-sans text-sm font-semibold text-(--el-text)">{title}</h2>
          <p className="font-sans text-xs text-(--el-text-secondary)">{subtitle}</p>
        </div>
      </div>
      {pills ? <div className="flex flex-wrap justify-end gap-1.5">{pills}</div> : null}
    </div>
  );
}

function StateBody({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 py-6 text-center">
      <span
        aria-hidden
        className="inline-flex h-11 w-11 items-center justify-center rounded-(--radius-card) bg-(--el-surface) text-(--el-text-secondary)"
      >
        {icon}
      </span>
      <h3 className="font-sans text-sm font-semibold text-(--el-text)">{title}</h3>
      <p className="max-w-prose font-sans text-sm text-(--el-text-secondary)">{children}</p>
    </div>
  );
}

/** The alarm's wording, from the page's translator and number format. */
function useWording() {
  const t = useTranslations('platformAdmin.alarms');
  const format = useFormatter();
  const tr = t as unknown as AlarmTranslate;
  return {
    t,
    word: (alarm: PlatformAlarmWireDTO, raised?: CapacityRaisedAlertWireDTO | null) =>
      wordAlarm(alarm, tr, (n) => format.number(n), raised),
    duration: (ms: number) => wordDuration(tr, ms),
    when: (iso: string) =>
      format.dateTime(new Date(iso), {
        timeZone: 'UTC',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
    date: (iso: string) =>
      format.dateTime(new Date(iso), { timeZone: 'UTC', day: 'numeric', month: 'short' }),
    time: (iso: string) =>
      format.dateTime(new Date(iso), {
        timeZone: 'UTC',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
  };
}

/** The capacity alert still raised under a capacity alarm. */
function raisedFor(
  alarm: PlatformAlarmWireDTO,
  raised: readonly CapacityRaisedAlertWireDTO[],
): CapacityRaisedAlertWireDTO | null {
  if (alarm.source !== 'capacity') return null;
  return (
    raised.find((r) => alarm.name === `Capacity ${r.provider}/${r.model} ${r.limitUnit}`) ?? null
  );
}

/** Scroll the ringed alarm's row into view once, when the page opens on it. */
function useScrollToAlarm(alarmId: string | null) {
  useEffect(() => {
    if (!alarmId) return;
    document.getElementById(`alarm-${alarmId}`)?.scrollIntoView?.({ block: 'center' });
  }, [alarmId]);
}

const FOCUS_RING = 'bg-(--el-surface-soft) ring-2 ring-(--focus-ring-color)';

function FiringCard({
  view,
  focusId,
  now,
}: {
  view: AlarmsBoardView;
  focusId: string | null;
  now: Date;
}) {
  const { t } = useWording();
  useScrollToAlarm(focusId && view.current.some((a) => a.id === focusId) ? focusId : null);
  return (
    <Card
      data-testid="alarms-firing"
      header={
        <CardHead
          icon={<Siren className="h-4 w-4" />}
          title={t('firing.title')}
          subtitle={t('firing.subtitle', {
            hours: Math.round(ALARM_REMINDER_INTERVAL_MS / 3_600_000),
          })}
        />
      }
    >
      <ul aria-label={t('firing.title')} className="flex flex-col gap-3">
        {view.current.map((alarm) => (
          <FiringRow
            key={alarm.id}
            alarm={alarm}
            raised={raisedFor(alarm, view.capacityRaised)}
            focused={alarm.id === focusId}
            now={now}
          />
        ))}
      </ul>
    </Card>
  );
}

function FiringRow({
  alarm,
  raised,
  focused,
  now,
}: {
  alarm: PlatformAlarmWireDTO;
  raised: CapacityRaisedAlertWireDTO | null;
  focused: boolean;
  now: Date;
}) {
  const { t, word, duration, when } = useWording();
  const words = word(alarm, raised);
  return (
    <li
      id={`alarm-${alarm.id}`}
      data-alarm-id={alarm.id}
      data-focused={focused ? 'true' : undefined}
      aria-current={focused ? 'true' : undefined}
      className={`flex flex-col gap-2 rounded-(--radius-card) border border-(--el-border) border-l-[3px] border-l-(--el-danger) p-(--spacing-card-padding-16) ${focused ? FOCUS_RING : 'bg-(--el-page-bg)'}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Pill severity="danger">
          <OctagonAlert aria-hidden className={GLYPH} />
          {t('status.firing')}
        </Pill>
        <SourcePill source={alarm.source} />
        {words.unknown ? <Pill tone="awaiting">{t('unknown.badge')}</Pill> : null}
      </div>
      {words.unknown ? (
        <h3 className="break-all font-mono text-sm font-semibold text-(--el-text-identifier)">
          {words.title}
        </h3>
      ) : (
        <h3 className="font-serif text-lg text-(--el-text)">{words.title}</h3>
      )}
      {words.unknown ? (
        <>
          <p className="font-sans text-sm text-(--el-text-secondary)">{t('unknown.note')}</p>
          <ReasonBlock label={t('fact.reason')} reason={alarm.summary} />
        </>
      ) : (
        <p className="font-sans text-sm text-(--el-text-secondary)">{words.meaning}</p>
      )}
      <dl className="grid grid-cols-1 gap-2 font-sans text-xs sm:grid-cols-3">
        <Fact label={t('fact.since')}>{when(alarm.startedAt)} UTC</Fact>
        <Fact label={t('fact.lasting')}>
          {duration(now.getTime() - new Date(alarm.startedAt).getTime())}
        </Fact>
        <Fact label={t('fact.reminded')}>
          {alarm.lastRemindedAt ? (
            `${when(alarm.lastRemindedAt)} UTC`
          ) : (
            <em>{t('fact.notReminded')}</em>
          )}
        </Fact>
      </dl>
      {words.unknown ? null : (
        <p className="font-sans text-xs text-(--el-text-secondary)">
          {t('fact.name')}{' '}
          <code className="font-mono text-(--el-text-identifier)">{alarm.name}</code>
        </p>
      )}
      {words.capacityHref ? (
        <Link
          href={words.capacityHref}
          className="inline-flex w-fit items-center gap-1 rounded-(--radius-control) font-sans text-sm font-medium text-(--el-link) hover:text-(--el-link-pressed) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
        >
          {t('capacity.open')}
          <ExternalLink aria-hidden className={GLYPH} />
        </Link>
      ) : null}
    </li>
  );
}

function SourcePill({ source }: { source: PlatformAlarmWireDTO['source'] }) {
  const t = useTranslations('platformAdmin.alarms');
  return (
    <Pill tone="neutral">
      {source === 'capacity' ? t('source.capacity') : t('source.production')}
    </Pill>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-(--el-text-secondary)">{label}</dt>
      <dd className="text-(--el-text)">{children}</dd>
    </div>
  );
}

/** The reason an alarm gave, exactly as it said it. */
function ReasonBlock({ label, reason }: { label: string; reason: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="font-sans text-xs text-(--el-text-secondary)">{label}</span>
      <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-(--radius-control) bg-(--el-surface) px-(--spacing-tooltip-x) py-(--spacing-tooltip-y) font-mono text-xs text-(--el-text)">
        {reason}
      </pre>
    </div>
  );
}

function AllClearCard({ last }: { last: PlatformAlarmWireDTO | undefined }) {
  const { t, duration, date, time } = useWording();
  return (
    <Card data-testid="alarms-all-clear">
      <StateBody icon={<CircleCheck className="h-5 w-5" />} title={t('empty.noneFiring.title')}>
        {last?.endedAt
          ? t('empty.noneFiring.body', {
              date: date(last.endedAt),
              time: time(last.endedAt),
              duration: duration(
                new Date(last.endedAt).getTime() - new Date(last.startedAt).getTime(),
              ),
            })
          : ''}
      </StateBody>
    </Card>
  );
}

function PastCard({ view, focusId }: { view: AlarmsBoardView; focusId: string | null }) {
  const { t, word, duration, when } = useWording();
  const [rows, setRows] = useState(view.past);
  const [nextCursor, setNextCursor] = useState(view.nextCursor);
  const [total, setTotal] = useState(view.pastTotal);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useScrollToAlarm(focusId && rows.some((a) => a.id === focusId) ? focusId : null);

  const showOlder = useCallback(async () => {
    if (!nextCursor || loading) return;
    setLoading(true);
    setFailed(false);
    try {
      const res = await fetch(`/api/platform/alarms/past?cursor=${encodeURIComponent(nextCursor)}`);
      if (!res.ok) throw new Error(String(res.status));
      const page = (await res.json()) as PlatformPastAlarmsDTO & { past: PlatformAlarmWireDTO[] };
      setRows((cur) => [...cur, ...page.past]);
      setNextCursor(page.nextCursor);
      setTotal(page.pastTotal);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [nextCursor, loading]);

  return (
    <Card
      data-testid="alarms-past"
      header={
        <CardHead
          icon={<Clock className="h-4 w-4" />}
          title={t('past.title')}
          subtitle={t('past.subtitle')}
          pills={<Pill tone="neutral">{t('past.count', { count: total })}</Pill>}
        />
      }
      footer={
        rows.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p aria-live="polite" className="font-sans text-xs text-(--el-text-secondary)">
              {t('paging.showing', { shown: rows.length, total })}
            </p>
            {failed ? (
              <p role="alert" className="font-sans text-xs text-(--el-danger-on-surface)">
                {t('error.title')}
              </p>
            ) : null}
            {nextCursor ? (
              <Button variant="secondary" size="sm" loading={loading} onClick={showOlder}>
                {t('paging.more', { count: Math.min(PAST_WINDOW, total - rows.length) })}
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
    >
      {rows.length === 0 ? (
        <StateBody icon={<Clock className="h-5 w-5" />} title={t('empty.noPast.title')}>
          {t('empty.noPast.body')}
        </StateBody>
      ) : (
        <>
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full min-w-[40rem] border-collapse text-left font-sans text-sm">
              <caption className="sr-only">{t('past.title')}</caption>
              <thead>
                <tr className="border-b border-(--el-border) text-xs uppercase tracking-wide text-(--el-text-secondary)">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    {t('col.alarm')}
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    {t('col.status')}
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    {t('col.started')}
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    {t('col.ended')}
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    {t('col.lasted')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((alarm) => {
                  const words = word(alarm);
                  const focused = alarm.id === focusId;
                  return (
                    <tr
                      key={alarm.id}
                      id={`alarm-${alarm.id}`}
                      data-alarm-id={alarm.id}
                      aria-current={focused ? 'true' : undefined}
                      className={`border-b border-(--el-border-soft) align-top last:border-b-0 ${focused ? FOCUS_RING : ''}`}
                    >
                      <td className="py-3 pr-3">
                        <div className="flex flex-col gap-1">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <SourcePill source={alarm.source} />
                            {words.unknown ? (
                              <Pill tone="awaiting">{t('unknown.badge')}</Pill>
                            ) : null}
                          </span>
                          <span
                            className={
                              words.unknown
                                ? 'break-all font-mono text-xs font-semibold text-(--el-text-identifier)'
                                : 'font-serif text-base text-(--el-text)'
                            }
                          >
                            {words.title}
                          </span>
                          {words.unknown ? (
                            <code className="whitespace-pre-wrap break-words font-mono text-xs text-(--el-text)">
                              {alarm.summary}
                            </code>
                          ) : (
                            <code className="font-mono text-xs text-(--el-text-identifier)">
                              {alarm.name}
                            </code>
                          )}
                          {words.capacityHref ? (
                            <Link
                              href={words.capacityHref}
                              className="inline-flex w-fit items-center gap-1 font-sans text-xs font-medium text-(--el-link) hover:text-(--el-link-pressed) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
                            >
                              {t('capacity.open')}
                              <ExternalLink aria-hidden className={GLYPH} />
                            </Link>
                          ) : null}
                        </div>
                      </td>
                      <td className="py-3 pr-3">
                        <Pill severity="success">
                          <CircleCheck aria-hidden className={GLYPH} />
                          {t('status.ended')}
                        </Pill>
                      </td>
                      <td className="py-3 pr-3 whitespace-nowrap text-(--el-text)">
                        {when(alarm.startedAt)}
                      </td>
                      <td className="py-3 pr-3 whitespace-nowrap text-(--el-text)">
                        {alarm.endedAt ? when(alarm.endedAt) : ''}
                      </td>
                      <td className="py-3 whitespace-nowrap text-(--el-text)">
                        {alarm.endedAt
                          ? duration(
                              new Date(alarm.endedAt).getTime() -
                                new Date(alarm.startedAt).getTime(),
                            )
                          : ''}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <ul className="flex flex-col gap-2 sm:hidden" data-testid="alarms-past-list">
            {rows.map((alarm) => {
              const words = word(alarm);
              const focused = alarm.id === focusId;
              return (
                <li
                  key={alarm.id}
                  aria-current={focused ? 'true' : undefined}
                  className={`flex flex-col gap-1 rounded-(--radius-card) border border-(--el-border) p-(--spacing-card-padding-12) ${focused ? FOCUS_RING : ''}`}
                >
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Pill severity="success">
                      <CircleCheck aria-hidden className={GLYPH} />
                      {t('status.ended')}
                    </Pill>
                    <SourcePill source={alarm.source} />
                  </span>
                  <span
                    className={
                      words.unknown
                        ? 'break-all font-mono text-xs font-semibold text-(--el-text-identifier)'
                        : 'font-serif text-base text-(--el-text)'
                    }
                  >
                    {words.title}
                  </span>
                  <span className="font-sans text-xs text-(--el-text-secondary)">
                    {t('fact.started')} {when(alarm.startedAt)} · {t('fact.ended')}{' '}
                    {alarm.endedAt ? when(alarm.endedAt) : ''} · {t('fact.lasted')}{' '}
                    {alarm.endedAt
                      ? duration(
                          new Date(alarm.endedAt).getTime() - new Date(alarm.startedAt).getTime(),
                        )
                      : ''}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Card>
  );
}
