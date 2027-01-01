import { notFound, redirect } from 'next/navigation';
import { getSession } from '@/lib/auth';
import { NO_PROJECT_PATH } from '@/lib/navigation/landing';
import { getActiveProject } from '@/lib/projects';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { guardSettingsPage, settingsEntryKeys } from '../_guard';
import { ReleasesHeader } from './_components/ReleasesHeader';
import { ReleasesRoom } from './_components/ReleasesRoom';

// The Releases settings room (Story MOTIR-7138 · MOTIR-13855), drawn by MOTIR-13849
// (`design/settings/releases.mock.html` · `design/settings/design-notes.md` § Releases
// room). Mounted through its registry entry `releases` (General, under Phase). It sets no
// column of its own: the list takes the whole width of the settings pane.
//
// Everything that decides the response's STATUS is answered before the room renders, and
// the segment has no loading file, so a project that is not live answers a real 404:
//   1. THE PHASE, before the destination guard. A developing project has no such room, and
//      asking the key first would tell a member that it exists and is kept from them.
//   2. THE DESTINATION GUARD on the entry's VIEW key (`project:browse`).
// May the actor CHANGE a release is the entry's WRITE key, read off the registry.

export default async function ReleasesPage() {
  const session = await getSession();
  if (!session) redirect('/sign-in');

  const ctx = await getActiveProject();
  if (!ctx) redirect(NO_PROJECT_PATH);

  if (ctx.project.phase !== 'live') notFound();

  const refused = await guardSettingsPage('releases', ctx);
  if (refused) return refused;

  const held = await projectAccessService.getPermissions(ctx.projectId, {
    userId: ctx.userId,
    workspaceId: ctx.workspaceId,
  });

  return (
    <div className="flex flex-col gap-6">
      <ReleasesHeader />
      <ReleasesRoom
        projectKey={ctx.project.identifier}
        canChange={held.has(settingsEntryKeys('releases').write)}
      />
    </div>
  );
}
