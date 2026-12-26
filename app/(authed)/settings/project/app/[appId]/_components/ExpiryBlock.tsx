'use client';

import Link from 'next/link';
import { Clock } from 'lucide-react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { buttonVariants } from '@/components/ui/Button';

// The app's own surface's EXPIRY BLOCK (Story MOTIR-13134 · MOTIR-13452, design
// MOTIR-13133 §16.2), drawn only for an app that carries an expiry: when it ends, what
// happens then, and the way to keep it.
//
// ⚠️ THE REMAINING TIME IS A DURATION, NOT A RELATIVE TIME. The sentence already says
// "in" (后), so the phrase it takes carries no direction word: 6 days 4 hr, never "in 6
// days". `useRelativeTime` is for past activity and clamps a future instant to now, so it
// is not used either. The time is measured against the request's pinned now, so the
// server render and hydration print the same phrase. It decides no expiry: the instant is
// the read's own.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

type DurationUnit = 'day' | 'hour' | 'minute';

/** The two largest units of what is left: days and hours, or hours and minutes in the last day. */
export function remainingParts(remainingMs: number): [DurationUnit, number][] {
  const left = Math.max(remainingMs, 0);
  const days = Math.floor(left / DAY_MS);
  const hours = Math.floor((left % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((left % HOUR_MS) / MINUTE_MS);
  const parts: [DurationUnit, number][] =
    days > 0
      ? [
          ['day', days],
          ['hour', hours],
        ]
      : [
          ['hour', hours],
          ['minute', minutes],
        ];
  const said = parts.filter(([, value]) => value > 0);
  return said.length > 0 ? said : [['minute', 0]];
}

/** Where the keep-it action leads: the shipped plans page. */
export const KEEP_APP_HREF = '/plans';

export function ExpiryBlock({ expiresAt }: { expiresAt: Date }) {
  const t = useTranslations('settings.appSurface.expiry');
  const format = useFormatter();
  const now = useNow();
  const instant = new Date(expiresAt);
  const time = format.list(
    remainingParts(instant.getTime() - now.getTime()).map(([unit, value]) =>
      format.number(value, {
        style: 'unit',
        unit,
        unitDisplay: unit === 'day' ? 'long' : 'short',
      }),
    ),
    { type: 'unit', style: 'narrow' },
  );
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="app-surface-expiry">
      <div className="flex items-center gap-2 text-sm">
        <Clock aria-hidden className="size-4 shrink-0 text-(--el-text-secondary)" />
        <time dateTime={instant.toISOString()} className="font-medium text-(--el-text)">
          {t('label', { time })}
        </time>
      </div>
      <p className="text-xs text-(--el-text-secondary)">{t('end')}</p>
      <div>
        <Link href={KEEP_APP_HREF} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
          {t('keep')}
        </Link>
      </div>
    </div>
  );
}
