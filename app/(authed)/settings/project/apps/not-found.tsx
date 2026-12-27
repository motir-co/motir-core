import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { FolderX } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';
import { AppsHeader } from './_components/AppsHeader';

// The Apps room's NOT FOUND (Story MOTIR-13080 · MOTIR-13361, design MOTIR-13079
// panel 10): the project holds no repository Motir hosts. Rendered by the page's
// `notFound()`, so the response is a 404 — never a 200 with an empty room.
export default async function AppsNotFound() {
  const t = await getTranslations('settings.apps');
  return (
    <div className="mx-auto flex max-w-[46rem] flex-col gap-6">
      <AppsHeader title={t('title')} lede={t('lede')} />
      <Card data-testid="apps-not-found">
        <EmptyState
          icon={<FolderX aria-hidden />}
          title={t('notFound.title')}
          description={t('notFound.body')}
          action={
            <Link
              href={PROJECT_SETTINGS_ROOT}
              className="font-sans text-sm font-medium text-(--el-link) underline"
            >
              {t('notFound.back')}
            </Link>
          }
        />
      </Card>
    </div>
  );
}
