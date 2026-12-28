import { Suspense } from 'react';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getSession } from '@/lib/auth';
import { NO_PROJECT_PATH } from '@/lib/navigation/landing';
import { getActiveProject } from '@/lib/projects';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { projectAppSurfaceService } from '@/lib/services/projectAppSurfaceService';
import { guardSettingsPage } from '../../_guard';
import { AppSurfaceSection } from './AppSurfaceSection';
import { AppSurfaceSkeleton } from './_components/AppSurfaceSkeleton';

// The app's own surface (Story MOTIR-13134 · MOTIR-13453), drawn by MOTIR-13133
// (`design/build-directly/design-notes.md` §16). Mounted through its registry entry
// `app`, which is offered ONLY to a build-directly project: in a regular project the
// destination guard answers not-found before anything here is read.
//
// THE STATUS IS SETTLED BEFORE ANYTHING STREAMS. Everything that decides whether this
// address exists is answered above the in-page `<Suspense>`:
//   1. may this actor stand in the room, in this kind of project — the destination guard;
//   2. does this project own the build record the address names — `readOwnedBuild`. An
//      address for another project's record, or for none, is `notFound()`: a 404 with the
//      room's own not-found state (`not-found.tsx`).
// Only then does the surface's read stream in behind the skeleton. No `loading.tsx` sits
// above this segment: it would commit a 200 before the gate.
//
// The app's name is resolved up here as well, without the credit read, so a read that
// fails keeps the name as the page's heading. A name that cannot be read is left out: the
// read error then stands alone.
//
// One labelled region, named for the app details, wraps the boundary, so it is present
// while loading, loaded and on a failed read. The page writes nothing and starts nothing.

interface AppSurfacePageProps {
  params: Promise<{ appId: string }>;
}

export default async function ProjectAppSurfacePage({ params }: AppSurfacePageProps) {
  // The session and the active project start together. The order of the checks decides the
  // redirect, not the order of the reads: `getActiveProject` answers null without a session.
  const [session, ctx] = await Promise.all([getSession(), getActiveProject()]);
  if (!session) redirect('/sign-in');
  if (!ctx) redirect(NO_PROJECT_PATH);

  const refused = await guardSettingsPage('app', ctx);
  if (refused) return refused;

  const { appId } = await params;
  const actor = { userId: ctx.userId, workspaceId: ctx.workspaceId };
  const build = await buildProgressService.readOwnedBuild(appId, ctx.projectId, {
    workspaceId: ctx.workspaceId,
  });
  if (!build) notFound();

  const [t, name] = await Promise.all([
    getTranslations('settings.appSurface'),
    projectAppSurfaceService.readSurfaceName(appId, ctx.projectId, actor).catch((err) => {
      // The header falls back to no name; the failure is still recorded, by name only.
      console.error('[app surface] the app name could not be read', {
        buildRecordId: appId,
        detail: err instanceof Error ? err.name : 'unknown',
      });
      return null;
    }),
  ]);

  return (
    <section aria-label={t('regionName')} className="mx-auto w-full max-w-[64rem]">
      {/* Keyed by app, so another app's address shows the skeleton again rather than
          the previous app's figures. */}
      <Suspense key={appId} fallback={<AppSurfaceSkeleton />}>
        <AppSurfaceSection
          appId={appId}
          projectId={ctx.projectId}
          actor={actor}
          name={name}
          projectKey={ctx.project.identifier}
          repositoryId={build.repositoryId}
        />
      </Suspense>
    </section>
  );
}
