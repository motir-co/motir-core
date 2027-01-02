'use client';

import { useTranslations } from 'next-intl';
import { Clock } from 'lucide-react';
import type { CardReleaseDto } from '@/lib/dto/releases';
import type { StatusCategoryDto } from '@/lib/dto/workflows';

/**
 * A DONE CARD WHOSE RELEASE HAS NOT GONE OUT (Story MOTIR-7139 · MOTIR-13921), in one line
 * for every place that shows it. Nothing in every other case: the line goes when the
 * release is released, and nothing takes its place.
 */
export function NotYetReleasedLine({
  category,
  release,
}: {
  /** Null while the card's status is not known. */
  category: StatusCategoryDto | null;
  release: Pick<CardReleaseDto, 'version' | 'stage'> | null;
}) {
  const t = useTranslations('cardRelease');
  if (category !== 'done' || !release || release.stage === 'released') return null;
  return (
    <span className="flex min-w-0 items-start gap-1.5 text-xs leading-5 text-(--el-text-secondary)">
      <Clock className="mt-[3px] size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {t('notYetReleased', { version: release.version })}
      </span>
    </span>
  );
}
