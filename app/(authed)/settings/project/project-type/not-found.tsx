import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { FolderX } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';
import { ProjectTypeHeader } from './_components/ProjectTypeHeader';

// The Project type room's NOT FOUND (Story MOTIR-13098 · MOTIR-13168): the
// address exists only in a build-directly project, so a regular project's
// request lands here as a 404, never as a 200 with an empty room.
export default async function ProjectTypeNotFound() {
  const t = await getTranslations('settings.projectType');
  return (
    <div className="mx-auto flex max-w-[46rem] flex-col gap-6">
      <ProjectTypeHeader title={t('title')} lede={t('lede')} />
      <Card data-testid="project-type-not-found">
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
