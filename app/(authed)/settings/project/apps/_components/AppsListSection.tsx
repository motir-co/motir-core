import type { AppsRoomPageDto } from '@/lib/dto/appsRoom';
import { appsRoomService } from '@/lib/services/appsRoomService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { AppsEmptyState } from './AppsEmptyState';
import { AppsReadError } from './AppsReadError';
import { ShowMoreApps } from './ShowMoreApps';

// The Apps room's server read (Story MOTIR-13080 · MOTIR-13361), streamed inside
// the page's `<Suspense>` once the page has settled the status. ONE read decides
// which of three states renders: a read that throws is the read error state with
// Try again, a read that answered no app is the No apps yet state, and anything
// else is the list. So the empty state is reachable only after a read that
// succeeded — a failure never reads as "no apps".
//
// The list is the Show more island (MOTIR-13362), seeded with the page read here:
// it draws these rows and fetches the pages after them itself.
//
// The failure is caught here rather than thrown to a route-level error boundary,
// which would replace the room's header and the settings chrome.

export async function AppsListSection({
  projectId,
  projectKey,
  actor,
}: {
  projectId: string;
  /** The project's key, which the island's next-page request is addressed by. */
  projectKey: string;
  actor: ServiceContext;
}) {
  let page: AppsRoomPageDto;
  try {
    page = await appsRoomService.listRunningApps(projectId, actor);
  } catch {
    return <AppsReadError />;
  }
  if (page.apps.length === 0) return <AppsEmptyState />;
  return <ShowMoreApps projectKey={projectKey} initialPage={page} />;
}
