import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { NoAccessState } from '@/components/projects/NoAccessState';
import { parsePage } from '@/lib/issues/issueListView';
import { memberPageContext, pageScope } from '@/lib/pages/projectPageContext';
import { ReleaseNotFoundError } from '@/lib/releases/errors';
import { releasePageService } from '@/lib/services/releasePageService';
import { ReleasePageView } from '../_components/ReleasePageView';

// One release, `/releases/[releaseId]` (Story MOTIR-7139 · MOTIR-13921), drawn by
// `design/releases/releases--read-and-delete.mock.html`.
//
// ⚠️ THE PHASE, THEN THE ACCESS, THEN THE RELEASE, and all three before anything is sent: a
// person without access is not told whether it exists, and a missing one is a real 404.
// That is also why there is no `loading.tsx`. Only then does the island read the cards.

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('releases');
  return { title: t('title') };
}

export default async function ReleasePage({
  params,
  searchParams,
}: {
  params: Promise<{ releaseId: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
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

  const { releaseId } = await params;
  const key = ctx.project.identifier;
  try {
    await releasePageService.getRelease({ key, ctx: pageScope(ctx).service, releaseId });
  } catch (err) {
    if (err instanceof ReleaseNotFoundError) notFound();
    throw err;
  }

  return (
    <ReleasePageView
      key={releaseId}
      projectKey={key}
      releaseId={releaseId}
      startPage={parsePage((await searchParams).page)}
    />
  );
}
