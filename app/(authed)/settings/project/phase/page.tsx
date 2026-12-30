import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getSession } from '@/lib/auth';
import { getActiveProject } from '@/lib/projects';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { NO_PROJECT_PATH } from '@/lib/navigation/landing';
import { SettingsPaneFrame } from '@/components/settings/SettingsPaneFrame';
import { guardSettingsPage, settingsEntryKeys } from '../_guard';
import { ProjectPhaseSection } from './_components/ProjectPhaseSection';

// The Phase settings room (Story MOTIR-7137 · MOTIR-13810), drawn by MOTIR-13806
// (`design/settings/project-phase.mock.html` · `design/settings/design-notes.md`
// § Phase room). Mounted through its registry entry `phase` (General, under Details).
//
// Everything that decides whether this address exists is answered above the
// `<Suspense>`: the session, the active project, and the destination guard on the
// entry's VIEW key (`project:browse`). May the actor CHANGE the phase is the entry's
// WRITE key, read off the registry through `settingsEntryKeys` and never typed here.
// Only then does the phase's read stream in under the real header.

export default async function ProjectPhasePage() {
  const session = await getSession();
  if (!session) redirect('/sign-in');

  const ctx = await getActiveProject();
  if (!ctx) redirect(NO_PROJECT_PATH);

  // THE DESTINATION GUARD (MOTIR-2469) on the entry's VIEW key.
  const refused = await guardSettingsPage('phase', ctx);
  if (refused) return refused;

  const actor = { userId: ctx.userId, workspaceId: ctx.workspaceId };
  const [t, held] = await Promise.all([
    getTranslations('settings.phase'),
    projectAccessService.getPermissions(ctx.projectId, actor),
  ]);

  return (
    <div className="mx-auto flex max-w-[42rem] flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="font-serif text-3xl font-semibold text-(--el-text)">{t('title')}</h1>
        <p className="text-(--el-text-muted) font-sans text-sm">{t('pageDescription')}</p>
      </header>

      <Suspense fallback={<SettingsPaneFrame />}>
        <ProjectPhaseSection
          projectKey={ctx.project.identifier}
          actor={actor}
          canChange={held.has(settingsEntryKeys('phase').write)}
        />
      </Suspense>
    </div>
  );
}
