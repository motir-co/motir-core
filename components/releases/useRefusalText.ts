'use client';

import { useLocale, useTranslations } from 'next-intl';
import type { Locale } from '@/lib/i18n/locales';
import type { CardReleaseRefusal } from '@/lib/releases/cardReleaseClient';
import { formatDate } from '@/lib/utils/datetime';

/** Why a card's release was not changed, in the product's words and never the server's. */
export function useRefusalText() {
  const t = useTranslations('cardRelease.refused');
  const locale = useLocale() as Locale;
  return (
    refusal: Exclude<CardReleaseRefusal, { kind: 'failed' }>,
    /** The version the change was about, and how many cards were picked. */
    { version, picked }: { version: string; picked: number },
  ): string => {
    if (refusal.kind === 'notOpen') {
      const next = refusal.nextOpenRelease;
      return next
        ? t('notOpenNext', {
            version,
            next: next.version,
            date: formatDate(next.releaseDate, locale),
          })
        : t('notOpen', { version });
    }
    if (refusal.kind === 'cardDone') {
      return picked > 1 && refusal.cards.length === picked
        ? t('allDone', { count: picked })
        : t('cardDone', { key: refusal.cards[0]!.key });
    }
    return refusal.kind === 'gone' ? t('gone') : t('other');
  };
}
