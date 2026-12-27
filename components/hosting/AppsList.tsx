'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowRight } from 'lucide-react';
import { buttonVariants } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import type { AppsRoomRowDto } from '@/lib/dto/appsRoom';

// The Apps room's list (Story MOTIR-13080 · MOTIR-13361, design MOTIR-13079
// panels 4 and 5 as corrected by MOTIR-13133 §16.4): one row per running app,
// its name and the ONE control that opens it.
//
// A client component on purpose: the room's server section renders it with the
// first page, and the Show more island renders the same markup over the rows it
// has gathered. It takes the rows and nothing else — no paging state, no cursor,
// no fetch and no control of its own.
//
// THE ROW IS NOT ONE BIG LINK. The app's name is plain text; only the control is
// an anchor, and it is a Link rather than a button because opening an app is
// navigation. Its address is the row's own `href`, composed once by the read.

export function AppRow({ app }: { app: AppsRoomRowDto }) {
  const t = useTranslations('settings.apps');
  return (
    <li
      data-testid="apps-row"
      className="flex items-center justify-between gap-4 border-b border-(--el-border-soft) py-(--spacing-control-y-8) last:border-b-0"
    >
      <span className="min-w-0 truncate font-sans text-sm font-medium text-(--el-text)">
        {app.name}
      </span>
      <Link
        href={app.href}
        aria-label={t('row.openAria', { name: app.name })}
        className={buttonVariants({ variant: 'secondary', size: 'sm' })}
      >
        <span>{t('row.open')}</span>
        <ArrowRight className="size-3.5" aria-hidden />
      </Link>
    </li>
  );
}

export function AppsList({ apps }: { apps: AppsRoomRowDto[] }) {
  const t = useTranslations('settings.apps');
  return (
    <Card>
      <ul aria-label={t('list.label')} data-testid="apps-list" className="flex flex-col">
        {apps.map((app) => (
          <AppRow key={app.id} app={app} />
        ))}
      </ul>
    </Card>
  );
}
