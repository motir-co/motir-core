import { getActiveProject } from '@/lib/projects';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { settingsEntryHref, visibleSettingsNav } from '@/lib/settings/projectSettingsNav';
import { AppSurfaceNotFound } from './_components/AppSurfaceNotFound';

// The app's own surface's NOT FOUND (Story MOTIR-13134 · MOTIR-13453): an address for an
// app this project does not own, for no app at all, or opened in a regular project, lands
// here as a 404 — never as a 200 with an empty room. It carries no copy of its own.
//
// Back leads to the first OTHER settings room this project offers the person, taken from
// the registry's own filter: the settings root answers not-found in a build-directly
// project, so it is never typed here. With no room to offer there is no link.
async function firstOtherRoomHref(): Promise<string | null> {
  const ctx = await getActiveProject();
  if (!ctx) return null;
  const held = await projectAccessService.getPermissions(ctx.projectId, {
    userId: ctx.userId,
    workspaceId: ctx.workspaceId,
  });
  const rooms = visibleSettingsNav(held, undefined, {
    publicProjectsAvailable: false,
    projectKind: ctx.project.kind,
  }).filter((entry) => entry.id !== 'app');
  const [first] = rooms;
  return first ? settingsEntryHref(first) : null;
}

export default async function ProjectAppSurfaceNotFound() {
  // A failed lookup costs the link, not the page: the state still says what happened.
  const backHref = await firstOtherRoomHref().catch(() => null);
  return (
    <div className="mx-auto w-full max-w-[64rem]">
      <AppSurfaceNotFound backHref={backHref} />
    </div>
  );
}
