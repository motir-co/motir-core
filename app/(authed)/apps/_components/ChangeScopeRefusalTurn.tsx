'use client';

import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import type { DirectChangeTurnDto } from '@/lib/dto/directChangeThread';
import { MotirTurn } from './ChangeTurn';

/** Where a build-directly project is changed into a regular one. */
export const PROJECT_TYPE_SETTINGS_HREF = '/settings/project/project-type';

/**
 * The change needs work a direct change may not touch. It says which part, in plain
 * words, and offers the one way on. A refusal that named no part says what Motir wrote.
 */
export function ChangeScopeRefusalTurn({ turn }: { turn: DirectChangeTurnDto }) {
  const t = useTranslations('apps.change.scope');
  const format = useFormatter();
  return (
    <MotirTurn kind="change_scope_refusal">
      <p className="font-medium">{t('heading')}</p>
      <p className="whitespace-pre-wrap">
        {turn.outOfScope.length > 0
          ? t('body', { parts: format.list(turn.outOfScope, { type: 'conjunction' }) })
          : turn.text}
      </p>
      <Link
        href={PROJECT_TYPE_SETTINGS_HREF}
        className="rounded-(--radius-control) font-medium text-(--el-link) underline underline-offset-2 hover:text-(--el-link-pressed) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
      >
        {t('wayOn')}
      </Link>
    </MotirTurn>
  );
}
