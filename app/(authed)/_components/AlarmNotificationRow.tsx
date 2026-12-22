'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { Check, CircleCheck, Siren } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import type { PlatformAlarmNotificationWireDTO } from '@/lib/dto/platformAlarms';
import { useRelativeTime } from '@/lib/hooks/useRelativeTime';
import {
  alarmPageHref,
  wordAlarm,
  wordDuration,
  type AlarmTranslate,
} from '@/lib/platformAlarms/present';

// One ALARM notification in the drawer (MOTIR-13116, design MOTIR-13114
// `platform-admin/design-notes.md` § AMENDMENT 2026-12-21 — Alarms, panels 9–11): the
// actorless row the production-crash notification uses — unread dot, the glyph in the
// avatar slot, the one-line summary with the alarm's plain-words name in strong type, the
// time on the right, a one-line excerpt, and the mark-read tick as a SIBLING of the link.
//
// An alarm has ONE row for its whole life: a reminder and the end rewrite it, so this
// row says what happened LAST — started, still on or ended. A click opens the alarms
// page on this alarm and marks the row read.

export function AlarmNotificationRow({
  notification,
  onActivate,
  onMarkRead,
}: {
  notification: PlatformAlarmNotificationWireDTO;
  /** The row was opened — mark read; the link navigates. */
  onActivate: (n: PlatformAlarmNotificationWireDTO) => void;
  /** The hover tick was pressed — mark read without navigating. */
  onMarkRead: (n: PlatformAlarmNotificationWireDTO) => void;
}) {
  const t = useTranslations('notifications');
  const tAlarms = useTranslations('platformAdmin.alarms');
  const format = useFormatter();
  const relativeTime = useRelativeTime();

  const read = notification.readAt !== null;
  const { kind, alarm } = notification;
  const ended = kind === 'ended';
  const Icon = ended ? CircleCheck : Siren;
  const words = wordAlarm(alarm, tAlarms as unknown as AlarmTranslate, (n) => format.number(n));
  const notifiedAt = new Date(notification.notifiedAt);
  const startedAt = new Date(alarm.startedAt);
  const toDuration = (ms: number) => wordDuration(tAlarms as unknown as AlarmTranslate, ms);

  // The excerpt is in the READER'S own clock, as every notification excerpt is.
  const date = format.dateTime(startedAt, { day: 'numeric', month: 'short' });
  const time = format.dateTime(startedAt, { hour: 'numeric', minute: '2-digit' });
  const excerpt =
    kind === 'started'
      ? t('excerpt.alarmStarted', { date, time })
      : kind === 'still_on'
        ? t('excerpt.alarmReminded', {
            duration: toDuration(notifiedAt.getTime() - startedAt.getTime()),
            date,
            time,
          })
        : t('excerpt.alarmEnded', {
            duration: toDuration(
              (alarm.endedAt ? new Date(alarm.endedAt) : notifiedAt).getTime() -
                startedAt.getTime(),
            ),
            date: format.dateTime(alarm.endedAt ? new Date(alarm.endedAt) : notifiedAt, {
              day: 'numeric',
              month: 'short',
            }),
            time: format.dateTime(alarm.endedAt ? new Date(alarm.endedAt) : notifiedAt, {
              hour: 'numeric',
              minute: '2-digit',
            }),
          });

  const strong = (chunks: ReactNode) => (
    <strong
      className={cn(
        'font-semibold',
        read ? 'text-(--el-text-secondary)' : 'text-(--el-text-strong)',
      )}
    >
      {chunks}
    </strong>
  );
  const summary = t.rich(
    kind === 'started'
      ? 'summary.alarmStarted'
      : kind === 'still_on'
        ? 'summary.alarmReminded'
        : 'summary.alarmEnded',
    { alarm: words.title, s: strong },
  );

  const rowClass = cn(
    'flex items-start gap-2.5 py-3 pr-10 pl-3 text-left transition-colors',
    read ? 'hover:bg-(--el-surface)' : 'bg-(--el-surface-soft) hover:bg-(--el-surface)',
  );

  return (
    <div
      data-alarm-notification={kind}
      className="relative border-b border-(--el-border-soft) last:border-b-0"
    >
      <Link
        href={alarmPageHref(alarm.id)}
        onClick={() => onActivate(notification)}
        className={rowClass}
      >
        <span
          aria-hidden
          className={cn(
            'mt-[13px] h-2 w-2 shrink-0 rounded-full',
            read ? 'bg-transparent' : 'bg-(--el-accent)',
          )}
        />
        <span
          aria-hidden
          className={cn(
            'inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full text-(--el-accent-text)',
            ended ? 'bg-(--el-notif-assigned)' : 'bg-(--el-notif-production-crashed)',
            read && 'opacity-60',
          )}
        >
          <Icon className="h-4 w-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline gap-2">
            <span
              className={cn(
                'min-w-0 flex-1 text-[13px] leading-[1.4]',
                read ? 'text-(--el-text-secondary)' : 'text-(--el-text)',
              )}
            >
              {summary}
            </span>
            <span
              className="shrink-0 text-[11px] whitespace-nowrap text-(--el-text-secondary)"
              title={format.dateTime(notifiedAt, { dateStyle: 'medium', timeStyle: 'short' })}
            >
              {relativeTime(notifiedAt)}
            </span>
          </span>
          <span className="truncate text-xs leading-[1.4] text-(--el-text-secondary)">
            {excerpt}
          </span>
        </span>
      </Link>
      {!read ? (
        <button
          type="button"
          aria-label={t('markRead')}
          onClick={() => onMarkRead(notification)}
          className="absolute top-2.5 right-2 inline-flex h-6 w-6 items-center justify-center rounded-(--radius-control) text-(--el-text-muted) hover:bg-(--el-muted) hover:text-(--el-text) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
        >
          <Check className="h-[15px] w-[15px]" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}
