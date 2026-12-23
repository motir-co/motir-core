import { buildProgressService } from '@/lib/services/buildProgressService';
import { AppsReadError } from './AppsReadError';
import { BuildProgressView } from './BuildProgressView';

async function readBuild(projectId: string, workspaceId: string) {
  const scope = { workspaceId };
  const build = await buildProgressService.readProjectBuild(projectId, scope);
  const jobId = build?.generationJobId ?? null;
  const reading = jobId
    ? await buildProgressService.readJobProgress(jobId, projectId, scope)
    : null;
  return { build, jobId, reading };
}

/** The streamed half. A project whose launch has not recorded its build yet is starting. */
export async function ProjectBuild({
  projectId,
  workspaceId,
}: {
  projectId: string;
  workspaceId: string;
}) {
  const read = await readBuild(projectId, workspaceId).catch((error: unknown) => {
    console.error('[build-page] the build read failed', { projectId, detail: String(error) });
    return null;
  });
  if (!read) return <AppsReadError />;
  const { build, jobId, reading } = read;
  return (
    <BuildProgressView
      buildRecordId={build?.id ?? null}
      jobId={jobId}
      outcome={build?.outcome ?? null}
      failureMessage={build?.failureMessage ?? null}
      initialReading={reading}
    />
  );
}
