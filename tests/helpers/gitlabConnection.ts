import { adminDb } from './adminDb';

/** The row id of the one GitLab connection made from a workspace — what the service's writes
 *  name a connection by (MOTIR-13764). Read as the owner, so no policy narrows it. */
export async function gitlabConnectionRowId(workspaceId: string): Promise<string> {
  const row = await adminDb.githubInstallation.findFirstOrThrow({
    where: { workspaceId, provider: 'gitlab' },
    select: { id: true },
  });
  return row.id;
}
