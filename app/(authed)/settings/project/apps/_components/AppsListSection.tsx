import { AppsList } from '@/components/hosting/AppsList';
import type { AppsRoomPageDto } from '@/lib/dto/appsRoom';
import { appsRoomService } from '@/lib/services/appsRoomService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { AppsEmptyState } from './AppsEmptyState';
import { AppsReadError } from './AppsReadError';

// The Apps room's server read (Story MOTIR-13080 · MOTIR-13361), streamed inside
// the page's `<Suspense>` once the page has settled the status. ONE read decides
// which of three states renders: a read that throws is the read error state with
// Try again, a read that answered no app is the No apps yet state, and anything
// else is the list. So the empty state is reachable only after a read that
// succeeded — a failure never reads as "no apps".
//
// The failure is caught here rather than thrown to a route-level error boundary,
// which would replace the room's header and the settings chrome.

export async function AppsListSection({
  projectId,
  actor,
}: {
  projectId: string;
  actor: ServiceContext;
}) {
  let page: AppsRoomPageDto;
  try {
    page = await appsRoomService.listRunningApps(projectId, actor);
  } catch {
    return <AppsReadError />;
  }
  if (page.apps.length === 0) return <AppsEmptyState />;
  return <AppsList apps={page.apps} />;
}
