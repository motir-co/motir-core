import { ProjectAppSurfaceReadError } from '@/lib/appSurface/errors';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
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
//
// The app's address (MOTIR-13610) is a separate read that fails soft: without it the Access
// place draws no address and offers no change, and the rest of the surface stands.

/** The app's production address, or null when it has none or it cannot be read. */
async function readAddress(
  workspaceId: string,
  repositoryId: string | null,
): Promise<string | null> {
  if (!repositoryId) return null;
  try {
    const app = await hostedApplicationService.getApplicationForRepository(
      workspaceId,
      repositoryId,
    );
    return app?.productionAddress ?? null;
  } catch (err) {
    console.error('[app surface] the app address could not be read', {
      repositoryId,
      detail: err instanceof Error ? err.name : 'unknown',
    });
    return null;
  }
}

export async function AppSurfaceSection({
  appId,
  projectId,
  actor,
  name,
  projectKey,
  repositoryId,
}: {
  appId: string;
  projectId: string;
  actor: AccessActorContext;
  /** The app's name, resolved by the page before the boundary; kept by the read error. */
  name: string | null;
  /** The project's key, which the access route is addressed by. */
  projectKey: string;
  /** The build record's repository row; null when it names none. */
  repositoryId: string | null;
}) {
  const reading = readAddress(actor.workspaceId, repositoryId);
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
  return (
    <AppSurface
      {...surface}
      projectKey={projectKey}
      repositoryId={repositoryId}
      address={await reading}
    />
  );
}
