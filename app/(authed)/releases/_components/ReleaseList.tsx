'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { Pencil, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import type { Locale } from '@/lib/i18n/locales';
import { cn } from '@/lib/utils/cn';
import { formatDate } from '@/lib/utils/datetime';

// The project's releases, one row each (Story MOTIR-7138 · MOTIR-13855), in the order the
// list answered them. The row spans the page: the version and the date keep a
// fixed column and the description takes everything left over. On a narrow screen the
// parts stack and the column heads go. Without the write key the controls are absent, and
// so are they on a release that has gone out. The version, and nothing else in the row,
// opens the release's page (MOTIR-13921).

const COLUMNS = 'md:grid md:grid-cols-[11rem_9rem_minmax(0,1fr)] md:items-start md:gap-x-8';
const WITH_CONTROLS = 'md:grid-cols-[11rem_9rem_minmax(0,1fr)_11rem]';
const ROW = 'px-(--spacing-card-padding) py-(--spacing-card-padding-16)';

export function ReleaseList({
  releases,
  canChange,
  onEdit,
  onDelete,
}: {
  releases: ProjectReleaseDto[];
  canChange: boolean;
  onEdit: (release: ProjectReleaseDto, opener: HTMLElement) => void;
  onDelete: (release: ProjectReleaseDto, opener: HTMLElement) => void;
}) {
  const t = useTranslations('releases');
  const locale = useLocale() as Locale;
  const columns = cn(COLUMNS, canChange && WITH_CONTROLS);

  return (
    <section
      data-surface="card"
      aria-label={t('title')}
      className="overflow-hidden rounded-(--radius-card) border border-(--el-border) bg-(--el-card) shadow-(--shadow-card)"
    >
      <div
        aria-hidden
        className={cn(
          'hidden border-b border-(--el-border-soft) bg-(--el-surface-soft) px-(--spacing-card-padding) py-(--spacing-card-padding-8) text-xs font-medium text-(--el-text-secondary)',
          columns,
        )}
      >
        <span>{t('version')}</span>
        <span>{t('releaseDate')}</span>
        <span>{t('description')}</span>
      </div>
      <ul className="m-0 list-none divide-y divide-(--el-border-soft) p-0">
        {releases.map((release) => (
          <li
            key={release.id}
            data-testid="release-row"
            className={cn('flex flex-col gap-2', ROW, columns)}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="m-0 min-w-0 font-sans text-sm font-semibold break-words">
                <Link
                  href={`/releases/${release.id}`}
                  className="rounded-(--radius-control) text-(--el-link) hover:text-(--el-link-pressed) hover:underline focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
                >
                  {release.version}
                </Link>
              </h2>
              {release.stage === 'released' ? (
                <Pill className="border-transparent bg-(--el-tint-mint) text-(--el-text-strong)">
                  {t('released')}
                </Pill>
              ) : null}
            </div>
            <time dateTime={release.releaseDate} className="text-sm text-(--el-text-secondary)">
              {formatDate(release.releaseDate, locale)}
            </time>
            <p
              className={cn(
                'm-0 min-w-0 text-sm leading-relaxed break-words whitespace-pre-line',
                release.description ? 'text-(--el-text)' : 'text-(--el-text-secondary)',
              )}
            >
              {release.description ?? t('noDescription')}
            </p>
            {canChange && release.stage === 'planned' ? (
              <div
                role="group"
                aria-label={release.version}
                className="flex flex-wrap items-center gap-2 md:justify-end"
              >
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<Pencil className="size-[13px]" aria-hidden />}
                  onClick={(event) => onEdit(release, event.currentTarget)}
                >
                  {t('edit')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  leftIcon={<Trash2 className="size-[13px]" aria-hidden />}
                  onClick={(event) => onDelete(release, event.currentTarget)}
                >
                  {t('delete.action')}
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
