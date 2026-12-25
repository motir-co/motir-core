import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getSession } from '@/lib/auth';
import { getActiveProject } from '@/lib/projects';
import { NO_PROJECT_PATH } from '@/lib/navigation/landing';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { guardSettingsPage, settingsEntryKeys } from '../_guard';
import { ConversionCard } from './_components/ConversionCard';
import { ProjectTypeHeader } from './_components/ProjectTypeHeader';

// The Project type settings room (Story MOTIR-13098 · MOTIR-13168), drawn by
// MOTIR-13133 (`design/build-directly/design-notes.md` §15.6 / §16.7). Mounted
// through its registry entry `project-type`, which is offered ONLY to a
// build-directly project: in a regular project the destination guard answers
// not-found before this page renders.
//
// The room holds one card, the conversion to a regular project (MOTIR-13099). Who
// is offered its control is the entry's WRITE key, read off the registry; the
// conversion action refuses everyone else by itself. No Suspense and no
// loading.tsx: nothing here streams.
export default async function ProjectTypePage() {
  const session = await getSession();
  if (!session) redirect('/sign-in');

  const ctx = await getActiveProject();
  if (!ctx) redirect(NO_PROJECT_PATH);

  const refused = await guardSettingsPage('project-type', ctx);
  if (refused) return refused;

  const [t, held] = await Promise.all([
    getTranslations('settings.projectType'),
    projectAccessService.getPermissions(ctx.projectId, {
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
    }),
  ]);
  return (
    <div className="mx-auto flex max-w-[46rem] flex-col gap-6">
      <ProjectTypeHeader title={t('title')} lede={t('lede')} />
      <ConversionCard
        projectId={ctx.projectId}
        canConvert={held.has(settingsEntryKeys('project-type').write)}
      />
    </div>
  );
}
