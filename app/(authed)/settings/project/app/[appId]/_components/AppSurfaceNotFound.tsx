'use client';

import Link from 'next/link';
import { FolderX } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';

// The app's own surface's NOT-FOUND state (Story MOTIR-13134 · MOTIR-13452, design
// MOTIR-13133 Panel 10): the shipped settings not-found shape, for an address that names
// no app this project owns.
//
// `backHref` is the first settings room this project offers the person, resolved by the
// route that renders this. With none to offer there is no link: a link to the settings
// root would answer not-found again in a build-directly project.
export function AppSurfaceNotFound({ backHref }: { backHref?: string | null }) {
  const t = useTranslations('settings.appSurface.notFound');
  return (
    <Card data-testid="app-surface-not-found">
      <EmptyState
        icon={<FolderX aria-hidden />}
        title={t('title')}
        description={t('body')}
        action={
          backHref ? (
            <Link
              href={backHref}
              className="font-sans text-sm font-medium text-(--el-link) underline"
            >
              {t('back')}
            </Link>
          ) : undefined
        }
      />
    </Card>
  );
}
