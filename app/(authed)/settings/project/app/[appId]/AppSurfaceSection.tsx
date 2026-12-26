import { ProjectAppSurfaceReadError } from '@/lib/appSurface/errors';
import { projectAppSurfaceService } from '@/lib/services/projectAppSurfaceService';
import type { AccessActorContext } from '@/lib/services/projectAccessService';
import { AppSurface } from './_components/AppSurface';
import { AppSurfaceError } from './_components/AppSurfaceError';

// The app's own surface's server read (Story MOTIR-13134 · MOTIR-13453), streamed inside
// the page's `<Suspense>` once the page has settled the status.
//
// ⚠️ A FAILED READ IS DRAWN HERE, NEVER THROWN AND NEVER A NOT-FOUND. The page already
// answered whether this project owns the record, and the response is committed as a 200
// by the time this runs. So a throw renders the read error with Try again, and so does a
// `null` (a record gone between the two reads): calling notFound() here would put a
// not-found body under a 200. Catching in the section keeps the room's region and the
// settings rail standing, which a route error boundary would replace.
export async function AppSurfaceSection({
  appId,
  projectId,
  actor,
  name,
}: {
  appId: string;
  projectId: string;
  actor: AccessActorContext;
  /** The app's name, resolved by the page before the boundary; kept by the read error. */
  name: string | null;
}) {
  let surface;
  try {
    surface = await projectAppSurfaceService.readSurface(appId, projectId, actor);
  } catch (err) {
    // The credit read logs its own failure in the service; anything else is logged here, by
    // name only, so no failed read of this surface goes unrecorded.
    if (!(err instanceof ProjectAppSurfaceReadError)) {
      console.error('[app surface] the surface could not be read', {
        buildRecordId: appId,
        detail: err instanceof Error ? err.name : 'unknown',
      });
    }
    return <AppSurfaceError name={name} />;
  }
  if (!surface) return <AppSurfaceError name={name} />;
  return <AppSurface {...surface} />;
}
