import { Suspense } from 'react';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { SettingsPaneFrame } from '@/components/settings/SettingsPaneFrame';
import { getSession } from '@/lib/auth';
import { hasMotirRepository } from '@/lib/environmentConfig/motirRepositories';
import { NO_PROJECT_PATH } from '@/lib/navigation/landing';
import { getActiveProject } from '@/lib/projects';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { guardSettingsPage } from '../_guard';
import { AppsHeader } from './_components/AppsHeader';
import { AppsListSection } from './_components/AppsListSection';

// The Apps settings room (Story MOTIR-13080 · MOTIR-13361), drawn by MOTIR-13079
// as corrected by MOTIR-13133 §16.4. Mounted through its registry entry `apps`
// (General, under Production): the project's running built apps, each with the
// one control that opens it.
//
// THE STATUS IS SETTLED BEFORE ANYTHING STREAMS — the Production room's grammar.
// Everything that decides whether this address exists is answered here, above the
// in-page `<Suspense>`:
//   1. may this actor stand in it, and is the room offered in this kind of
//      project — the destination guard, on the entry's view key;
//   2. does the project hold a repository Motir hosts — read through
//      `projectRepoSetService` (browse-gated). A project holding none is
//      `notFound()`: a 404 with the room's own not-found state (`not-found.tsx`).
// Only then does the list's read stream in behind the skeleton. No `loading.tsx`
// sits above this segment: it would commit a 200 before the gate.
//
// The room has no write, so it reads no key of its own and draws no write control.

export default async function ProjectAppsPage() {
  const session = await getSession();
  if (!session) redirect('/sign-in');

  const ctx = await getActiveProject();
  if (!ctx) redirect(NO_PROJECT_PATH);

  // THE DESTINATION GUARD (MOTIR-2469) on the entry's VIEW key.
  const refused = await guardSettingsPage('apps', ctx);
  if (refused) return refused;

  const actor = { userId: ctx.userId, workspaceId: ctx.workspaceId };
  const [t, rows] = await Promise.all([
    getTranslations('settings.apps'),
    projectRepoSetService.listByProject(ctx.projectId, actor),
  ]);
  if (!hasMotirRepository(rows)) notFound();

  return (
    <div className="flex w-full flex-col gap-6">
      <AppsHeader title={t('title')} lede={t('lede')} />
      <Suspense
        fallback={
          <div aria-busy="true" data-testid="apps-loading">
            <p role="status" className="sr-only">
              {t('loading.status')}
            </p>
            <SettingsPaneFrame />
          </div>
        }
      >
        <AppsListSection
          projectId={ctx.projectId}
          projectKey={ctx.project.identifier}
          actor={actor}
        />
      </Suspense>
    </div>
  );
}
