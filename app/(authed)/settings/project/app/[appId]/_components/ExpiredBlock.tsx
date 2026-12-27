'use client';

import Link from 'next/link';
import { Clock } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { buttonVariants } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import type { ProjectAppSurfaceExpiredDto } from '@/lib/dto/projectAppSurface';
import { useViewerTimeZone } from '@/lib/hooks/useViewerTimeZone';
import { expiredAppDuration } from '@/lib/hosting/expiredApp';
import { ONBOARDING_ENTRY_PATH } from '@/lib/navigation/landing';
import { CHOOSE_PLAN_HREF } from '@/lib/settings/choosePlanHref';

// The app's own surface's EXPIRED BLOCK (Story MOTIR-13402 · MOTIR-13404, design
// MOTIR-13403 §21.2): one card in the place of the App surface header, for an app Motir
// took down at its expiry. It says the app expired, when, how long it was kept for, that
// it cannot be brought back, and offers the two ways on.
//
// ⚠️ IT SAYS WHAT THE PAGE AT THE APP'S ADDRESS SAYS. The heading, the two actions and
// the wording of the kept-for time are that page's own strings (`expiredApp.*`), and the
// two destinations are that page's own, so the two expired surfaces cannot drift. Only
// the sentence differs: this surface is not at the app's address, so it says "its address".
//
// ⚠️ THE STATUS IS TEXT. The heading states it; no colour carries it. The moment is a
// `<time>` whose `datetime` is the instant, printed in the reader's locale and time zone.
// Both actions are links, primary first. The block adds no labelled region.

export function ExpiredBlock({ expired }: { expired: ProjectAppSurfaceExpiredDto }) {
  const t = useTranslations('settings.appSurface.expired');
  const shared = useTranslations('expiredApp');
  const format = useFormatter();
  const timeZone = useViewerTimeZone();
  const instant = new Date(expired.at);
  const kept = expiredAppDuration(expired.keptForHours);
  const duration = shared(`duration.${kept.unit}`, { n: kept.n });
  return (
    <Card data-testid="app-surface-expired">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <h2 className="text-base font-semibold text-(--el-text)">{shared('heading')}</h2>
          <div className="flex items-center gap-2 text-sm">
            <Clock aria-hidden className="size-4 shrink-0 text-(--el-text-secondary)" />
            <time dateTime={instant.toISOString()} className="font-medium text-(--el-text)">
              {t('moment', {
                date: format.dateTime(instant, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                  timeZone,
                }),
              })}
            </time>
          </div>
          <p className="text-sm text-(--el-text-secondary)">{t('body', { duration })}</p>
          <p className="text-xs text-(--el-text-secondary)">{t('noWayBack')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href={ONBOARDING_ENTRY_PATH}
            className={buttonVariants({ variant: 'primary', size: 'md' })}
          >
            {shared('startAgain')}
          </Link>
          <Link
            href={CHOOSE_PLAN_HREF}
            className={buttonVariants({ variant: 'secondary', size: 'md' })}
          >
            {shared('choosePlan')}
          </Link>
        </div>
      </div>
    </Card>
  );
}
