// How an alarm is worded for a person (MOTIR-13116, design MOTIR-13114): the one
// place that turns an alarm's name into its plain-words title and meaning, so the
// alarms page (server) and the notification bell (client) say the same thing.
//
// Pure and client-safe. It takes a translator scoped to `platformAdmin.alarms`
// rather than importing one, so both `getTranslations` and `useTranslations` fit.

import type { CapacityRaisedAlertWireDTO } from '@/lib/dto/platformAlarms';
import {
  durationParts,
  KIND_MESSAGE_KEY,
  SERVICE_MESSAGE_KEY,
  wordsFor,
  type AlarmNaming,
} from '@/lib/platformAlarms/words';

/** A translator over the `platformAdmin.alarms` messages. */
export type AlarmTranslate = (key: string, values?: Record<string, string | number>) => string;

/** Where a capacity alarm leads on to. */
export const CAPACITY_SCREEN_HREF = '/admin/capacity';

/** The page an alarm notification opens, ringing that alarm's row. */
export function alarmPageHref(alarmId: string): string {
  return `/admin/alarms?alarm=${encodeURIComponent(alarmId)}`;
}

export interface AlarmWording {
  /** The plain-words title, or the raw name when Motir has no words for it. */
  title: string;
  /** What it means, in plain words — `null` for an alarm Motir has no words for. */
  meaning: string | null;
  /** True when Motir has no plain-words text and shows the alarm as production sent it. */
  unknown: boolean;
  /** The capacity screen, for a capacity alarm. */
  capacityHref: string | null;
}

/**
 * Word one alarm. `raised` is the capacity alert still raised under it, when
 * there is one: its figures make the meaning exact. Without them (a past alarm, or
 * a race with the clear) the meaning falls back to what the alarm recorded.
 */
export function wordAlarm(
  alarm: AlarmNaming & { summary: string },
  t: AlarmTranslate,
  formatNumber: (value: number) => string,
  raised?: CapacityRaisedAlertWireDTO | null,
): AlarmWording {
  const words = wordsFor(alarm);
  if (words.type === 'known') {
    const key = KIND_MESSAGE_KEY[words.kind];
    const service = t(`service.${SERVICE_MESSAGE_KEY[words.service]}`);
    return {
      title: t(`known.${key}.title`, { service }),
      meaning: t(`known.${key}.meaning`, { service }),
      unknown: false,
      capacityHref: null,
    };
  }
  if (words.type === 'capacity') {
    const limit = t(`capacity.limit.${words.limitUnit}`);
    return {
      title: t('capacity.title', { model: words.model, limit }),
      meaning: raised
        ? t('capacity.meaning', {
            provider: words.provider,
            model: words.model,
            limit,
            observed: formatNumber(raised.observedValue),
            max: formatNumber(raised.limitValue),
            percent:
              raised.limitValue > 0
                ? Math.round((raised.observedValue / raised.limitValue) * 100)
                : 0,
            share: raised.alertSharePercent,
          })
        : alarm.summary,
      unknown: false,
      capacityHref: CAPACITY_SCREEN_HREF,
    };
  }
  return { title: alarm.name, meaning: null, unknown: true, capacityHref: null };
}

/** A length of time as its two largest units (*5 days 10 h*, *41 min*, *under 1 min*). */
export function wordDuration(t: AlarmTranslate, ms: number): string {
  const parts = durationParts(ms);
  switch (parts.unit) {
    case 'days':
      return t('duration', { days: parts.days, hours: parts.hours });
    case 'hours':
      return t('durationHours', { hours: parts.hours, minutes: parts.minutes });
    case 'minutes':
      return t('durationMinutes', { minutes: parts.minutes });
    case 'short':
      return t('durationShort');
  }
}
