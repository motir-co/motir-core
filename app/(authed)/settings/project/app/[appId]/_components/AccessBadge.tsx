'use client';

import { useTranslations } from 'next-intl';
import { Globe, Users } from 'lucide-react';
import { Pill } from '@/components/ui/Pill';
import { Spinner } from '@/components/ui/Spinner';
import type { ApplicationAccess } from '@/lib/publicAddresses/applicationAccess';

// The ACCESS BADGE (Story MOTIR-9817 · MOTIR-13610, design
// `design/build-directly/design-notes.md` §17.6): who can open the app as it is STORED, a
// glyph and the word, never colour alone. It says the stored value while a change is being
// saved, and it is not drawn at all when there is no value to say.

const VALUE = {
  members_only: { severity: 'info', Glyph: Users, word: 'value.membersOnly' },
  public: { severity: 'warning', Glyph: Globe, word: 'value.public' },
} as const;

export function AccessBadge({ access }: { access: ApplicationAccess }) {
  const t = useTranslations('settings.appSurface.access');
  const { severity, Glyph, word } = VALUE[access];
  return (
    <Pill severity={severity} data-testid="app-access-badge" data-access={access}>
      <Glyph className="size-3 shrink-0" aria-hidden />
      {t(word)}
    </Pill>
  );
}

/** The badge while the stored value is being read. */
export function AccessBadgeLoading() {
  const t = useTranslations('settings.appSurface.access');
  return (
    <Pill
      role="status"
      aria-busy="true"
      className="border-transparent bg-(--el-muted) text-(--el-text-secondary)"
      data-testid="app-access-badge-loading"
    >
      <Spinner size="sm" aria-hidden />
      {t('badge.loading')}
    </Pill>
  );
}
