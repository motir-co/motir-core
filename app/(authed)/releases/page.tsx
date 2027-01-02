import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { NoAccessState } from '@/components/projects/NoAccessState';
import { memberPageContext } from '@/lib/pages/projectPageContext';
import { ReleasesPageView } from './_components/ReleasesPageView';

// The Releases page, `/releases` (Story MOTIR-7138 · MOTIR-13855), drawn by MOTIR-13849
// (`design/releases/releases.mock.html` · `design/releases/design-notes.md`). A page of
// the project, reached from its own row in the left nav.
//
// A project that is not live has no releases, so its address answers the signed-in
// area's not-found. That is decided first and there is no `loading.tsx`, so it is a 404.

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('releases');
  return { title: t('title') };
}

export default async function ReleasesPage() {
  const ctx = await memberPageContext();
  if (ctx.project.phase !== 'live') notFound();

  const held = await ctx.permissions();
  if (!held.has('project:browse')) {
    const t = await getTranslations('projectAccess');
    return (
      <NoAccessState
        title={t('noAccessTitle')}
        description={t('noAccessDescription')}
        backHref="/dashboard"
        backLabel={t('backToProjects')}
      />
    );
  }

  return (
    <ReleasesPageView
      // Keyed, so a change of the active project never leaves the last one's releases up.
      key={ctx.project.id}
      projectKey={ctx.project.identifier}
      projectId={ctx.project.id}
      canChange={held.has('project:administer')}
      canEditCards={held.has('work_item:edit')}
    />
  );
}
