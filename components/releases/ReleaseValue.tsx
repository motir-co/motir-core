'use client';

import { useLocale, useTranslations } from 'next-intl';
import { PackageCheck } from 'lucide-react';
import { Pill } from '@/components/ui/Pill';
import type { CardReleaseDto } from '@/lib/dto/releases';
import type { Locale } from '@/lib/i18n/locales';
import { isOpenRelease } from '@/lib/releases/releaseDay';
import { formatDate } from '@/lib/utils/datetime';

/** What a card shows for its release, wherever it shows it (`releases--add-cards.mock.html`). */
export function ReleaseValue({ release }: { release: CardReleaseDto | null }) {
  const t = useTranslations('cardRelease');
  const tr = useTranslations('releases');
  const locale = useLocale() as Locale;
  if (!release) return <span className="text-(--el-text-secondary) italic">{t('none')}</span>;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
      <span className="flex max-w-full min-w-0 items-center gap-1.5">
        <PackageCheck className="size-4 shrink-0 text-(--el-text-secondary)" aria-hidden />
        <span className="min-w-0 truncate text-(--el-text)" title={release.version}>
          {release.version}
        </span>
      </span>
      <time dateTime={release.releaseDate} className="shrink-0 text-xs text-(--el-text-secondary)">
        {formatDate(release.releaseDate, locale)}
      </time>
      {release.stage === 'released' ? (
        <Pill className="border-transparent bg-(--el-tint-mint) text-(--el-text-strong)">
          {tr('released')}
        </Pill>
      ) : isOpenRelease(release) ? null : (
        <Pill tone="neutral">{t('dayOver')}</Pill>
      )}
    </span>
  );
}
