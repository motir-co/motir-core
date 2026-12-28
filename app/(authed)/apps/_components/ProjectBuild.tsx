import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { directBuildDeployService } from '@/lib/services/directBuildDeployService';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectsService } from '@/lib/services/projectsService';
import { isAppTakenDown } from '@/lib/hosting/expiredApp';
import type { WorkspaceContext } from '@/lib/workspaces/context';
import { AppsReadError } from './AppsReadError';
import type { BuildDeploy, RunningApp } from './buildPhase';
import { BuildProgressView } from './BuildProgressView';

/** The live version. An app taken down at its expiry has none and keeps its address, which
 *  is where its visitors read that it has expired, so the preview opens that. */
async function readRunning(
  workspaceId: string,
  build: BuildRecordDTO | null,
): Promise<RunningApp | null> {
  if (!build?.repositoryId) return null;
  const app = await hostedApplicationService.getApplicationForRepository(
    workspaceId,
    build.repositoryId,
  );
  if (!app) return null;
  const releaseId = app.currentRelease?.id ?? (build.expiredAt ? 'expired' : null);
  return releaseId ? { releaseId, address: app.productionAddress } : null;
}

/** The FIRST BUILD's own deploy, never a later change's: the turn that owns a change's
 *  deploy describes it, and this page's header, stages and notice keep to the build. What
 *  the later ones came to is read with it, so a failure they have outlived is not shown. */
async function readDeploy(projectId: string, scope: WorkspaceContext): Promise<BuildDeploy | null> {
  const first = await directBuildDeployService.getFirstBuildDeploy(projectId, scope);
  if (!first) return null;
  const { id, state, failureReason } = first.deploy;
  return { id, state, failureReason, later: first.later };
}

/**
 * Everything the page shows, in one read. ⚠️ THE JOB IS READ BEFORE THE DEPLOY: a build and
 * its deploy commit together, so a job read as succeeded has a deploy to find, and the
 * other way round the page could call a deploy missing that was about to be written.
 */
async function readBuild(projectId: string, scope: WorkspaceContext) {
  const { workspaceId } = scope;
  const build = await buildProgressService.readProjectBuild(projectId, { workspaceId });
  const jobId = build?.generationJobId ?? null;
  const reading = jobId
    ? await buildProgressService.readJobProgress(jobId, projectId, { workspaceId })
    : null;
  const [deploy, changeRun, choice, canDeploy, canCreateProject] = await Promise.all([
    readDeploy(projectId, scope),
    buildProgressService.readCurrentChangeRun(projectId, scope),
    build ? onboardingChoiceService.getChoice(build.choiceId, scope) : null,
    projectAccessService.canActorDeployApp(workspaceId, scope),
    projectsService.canOfferCreateProject(scope.userId, workspaceId),
  ]);
  // Last for the same reason: a deploy read as online has a running version to find.
  const running = await readRunning(workspaceId, build);
  const idea = choice?.ideaText ?? null;
  return { build, jobId, reading, deploy, changeRun, running, canDeploy, canCreateProject, idea };
}

/** The streamed half. A project whose launch has not recorded its build yet is starting. */
export async function ProjectBuild({
  projectId,
  workspaceId,
  userId,
}: {
  projectId: string;
  workspaceId: string;
  userId: string;
}) {
  const read = await readBuild(projectId, { userId, workspaceId }).catch((error: unknown) => {
    console.error('[build-page] the build read failed', { projectId, detail: String(error) });
    return null;
  });
  if (!read) return <AppsReadError />;
  const { build, jobId, reading, changeRun, ...rest } = read;
  return (
    <BuildProgressView
      projectId={projectId}
      buildRecordId={build?.id ?? null}
      jobId={jobId}
      outcome={build?.outcome ?? null}
      failureMessage={build?.failureMessage ?? null}
      initialReading={reading}
      initialChangeRun={changeRun}
      appExpired={build !== null && isAppTakenDown(build)}
      {...rest}
    />
  );
}
