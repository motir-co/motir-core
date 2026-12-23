import type { HostedApplicationDto } from '@/lib/dto/hostedApplications';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { AppFrame } from './AppFrame';
import { AppsReadError } from '../../_components/AppsReadError';
import { AppWithoutAddress } from './AppWithoutAddress';

/**
 * The page's streamed half: the app's address, then its frame. A build with no repository,
 * no hosted application or no address yet is the caller's own, so it reads as an app that
 * cannot be reached — not as a page that does not exist.
 */
export async function BuiltApp({
  workspaceId,
  repositoryId,
}: {
  workspaceId: string;
  repositoryId: string | null;
}) {
  let application: HostedApplicationDto | null;
  try {
    application = repositoryId
      ? await hostedApplicationService.getApplicationForRepository(workspaceId, repositoryId)
      : null;
  } catch (error) {
    console.error('[built-app-page] the address read failed', {
      repositoryId,
      detail: String(error),
    });
    return <AppsReadError />;
  }
  const address = application?.productionAddress;
  return address ? <AppFrame address={address} /> : <AppWithoutAddress />;
}
