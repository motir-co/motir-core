'use client';

import { useLocale, useTranslations } from 'next-intl';
import { Pill } from '@/components/ui/Pill';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import type { Locale } from '@/lib/i18n/locales';
import { cn } from '@/lib/utils/cn';
import { formatDate } from '@/lib/utils/datetime';

/**
 * What a release is, at the top of its page (MOTIR-13921), in the words of the Releases
 * list. Its stage is a word, and a day that has passed is said in a sentence too, so a
 * late release is never taken for one that went out.
 */
export function ReleaseFacts({ release }: { release: ProjectReleaseDto }) {
  const t = useTranslations('releases');
  const tc = useTranslations('cardRelease');
  const locale = useLocale() as Locale;
  const released = release.stage === 'released';
  return (
    <header className="flex flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <h1 className="m-0 min-w-0 font-serif text-2xl font-semibold break-words text-(--el-text)">
          {release.version}
        </h1>
        {released ? (
          <Pill className="border-transparent bg-(--el-tint-mint) text-(--el-text-strong)">
            {t('released')}
          </Pill>
        ) : (
          <Pill tone="neutral">{release.open ? t('planned') : tc('dayOver')}</Pill>
        )}
      </div>
      <p className="m-0 text-sm text-(--el-text-secondary)">
        {t('releaseDate')}:{' '}
        <time dateTime={release.releaseDate} className="font-medium text-(--el-text)">
          {formatDate(release.releaseDate, locale)}
        </time>
      </p>
      {!released && !release.open ? (
        <p className="m-0 text-sm text-(--el-text)">{t('page.late')}</p>
      ) : null}
      <p
        className={cn(
          'm-0 max-w-prose text-sm leading-relaxed break-words whitespace-pre-line',
          release.description ? 'text-(--el-text)' : 'text-(--el-text-secondary)',
        )}
      >
        {release.description ?? t('noDescription')}
      </p>
    </header>
  );
}
