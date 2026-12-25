import { randomUUID } from 'node:crypto';
import {
  awsManagementCredentials,
  buildContainerAccrual,
  FLEET_CONTAINER_SIZE,
  resolveContainerRate,
  serverlessHostingConfig,
  serverlessImageDigest,
  serverlessPushSessionPolicy,
  serverlessRegistryLogin,
  type ContainerHandle,
  type ContainerOrchestrator,
  type ContainerStatus,
  type HostingDeployPort,
  type PushNamespace,
  type ServerlessRegistryLogin,
  type TeardownReason,
  type UsageAttribution,
} from '@motir/orchestrator';
import { getGitProvider, requireRepoTarballUrlResolver } from '@/lib/git';
import type { GitProviderId } from '@/lib/git/types';
import {
  DIRECT_BUILD_EXIT,
  DIRECT_BUILD_SLOT_TTL_SECONDS,
  DIRECT_BUILD_TIMEOUT_SECONDS,
  directBuildArtifactRef,
  directBuildImage,
} from '@/lib/hosting/directBuildImage';
import { DirectBuildImageFailedError, type DirectBuildImageStage } from '@/lib/hosting/errors';
import {
  fleetRunnerRegion,
  getHostingDeployPort,
  getOrchestrator,
  recordContainerAccrual,
  recordContainerUsage,
} from '@/lib/orchestrator';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { fleetCeilingService } from '@/lib/services/fleetCeilingService';
import { withSystemContext } from '@/lib/workspaces/context';

// A DIRECTLY BUILT APP'S COMMIT → ITS RELEASE IMAGE (Story MOTIR-13272 ·
// MOTIR-13493), pushed to the app's own namespace in the serverless account's
// registry under Motir's identity. The app's repository runs no pipeline for it.
//
// The worker is a Fargate task and runs no Docker, so the build is ONE container
// on Motir's fleet (`infra/direct-build/`). It is handed a short-lived link to the
// one commit's source and a short-lived login that can push to the one repository,
// and nothing else: no GitHub or Motir token, no database credential.
//
// ⚠️ NOTHING THE CONTAINER SAYS IS TRUSTED. Its exit code decides only which
// failure is reported; the digest is read back from the registry.
//
// ⚠️ TORN DOWN AND GIVEN BACK ON EVERY PATH. A container that could not be torn
// down keeps its fleet slot until it ages out: it may still be running.

const WORKLOAD = 'direct_build_image' as const;
const BOOT_DEADLINE_MS = 120_000;
/** Short, because a machine that ended deletes itself with its exit code. */
const POLL_MS = 3_000;
/** How often a running build's cost is written down, which is also what tells the
 *  fleet's reconciler whose machine it is. */
const CHECKPOINT_MS = 60_000;
const MAX_READ_FAILURES = 3;
/** The builder's Docker daemon needs a disk of its own (`ContainerSpec.dockerVolumeGb`). */
const DOCKER_VOLUME_GB = 20;

export interface BuildAndPushImageInput {
  readonly projectRepositoryId: string;
  /** The 40-hex commit; the image is tagged with it. */
  readonly commitSha: string;
}

export interface PushedImage {
  readonly ref: string;
  readonly digest: string;
}

/** The host's link to one commit's archive. A credential: never logged. */
type ArchiveUrlResolver = (
  installationId: string,
  owner: string,
  name: string,
  commitSha: string,
) => Promise<string>;

export interface DirectBuildImageDeps {
  readonly containers?: () => ContainerOrchestrator;
  readonly hosting?: () => Pick<HostingDeployPort, 'ensurePushNamespace'>;
  /** Throws for a host that serves no archive link. */
  readonly archiveUrlResolver?: (provider: GitProviderId) => ArchiveUrlResolver;
  readonly pushLogin?: (namespace: PushNamespace) => Promise<ServerlessRegistryLogin>;
  readonly imageDigest?: (imageRepository: string, tag: string) => Promise<string | null>;
  readonly builderImage?: () => string;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Who may push: the scoped role, assumed from Motir's management role. Both must
 *  be configured, so no operator profile is ever read in their place. */
function pushIdentity() {
  const config = serverlessHostingConfig();
  return { config, sourceCredentials: awsManagementCredentials(process.env) };
}

const DEFAULT_DEPS: Required<DirectBuildImageDeps> = {
  containers: getOrchestrator,
  hosting: () => getHostingDeployPort('serverless'),
  archiveUrlResolver: (provider) => requireRepoTarballUrlResolver(getGitProvider(provider)),
  pushLogin: async ({ pushNamespace }) => {
    const identity = pushIdentity();
    return serverlessRegistryLogin({
      ...identity,
      sessionPolicy: serverlessPushSessionPolicy(identity.config, pushNamespace),
    });
  },
  imageDigest: async (repository, tag) => serverlessImageDigest(repository, tag, pushIdentity()),
  builderImage: directBuildImage,
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The app's repository, resolved, and where its source is fetched from. */
interface Subject {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly provider: GitProviderId;
  readonly installationId: string;
  readonly owner: string;
  readonly name: string;
}

/** Everything one boot needs, resolved before a slot is taken. */
interface Plan {
  readonly input: BuildAndPushImageInput;
  readonly subject: Subject;
  readonly orchestrator: ContainerOrchestrator;
  readonly image: string;
  readonly region: string;
  readonly imageRepository: string;
  readonly login: ServerlessRegistryLogin;
  readonly archiveUrl: ArchiveUrlResolver;
}

/** How a container ended, as the poll saw it. */
interface Ending {
  readonly reason: TeardownReason;
  readonly startedAt: Date | null;
  readonly exitCode: number | null;
  readonly detail: string;
}

/** Run a step; anything it throws becomes this stage's failure. The cause's CLASS
 *  is named and never its message, which can quote a link or a provider's words. */
async function at<T>(stage: DirectBuildImageStage, step: () => T | Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    const name = err instanceof Error ? err.name : 'unknown error';
    throw new DirectBuildImageFailedError(stage, name, { cause: err });
  }
}

async function readSubject({
  projectRepositoryId,
  commitSha,
}: BuildAndPushImageInput): Promise<Subject> {
  if (!/^[0-9a-f]{40}$/.test(commitSha)) {
    throw new DirectBuildImageFailedError('repository', 'not a commit');
  }
  const found = await withSystemContext(async (tx) => {
    const row = await projectRepoRepository.findImageBuildSubjectInTx(projectRepositoryId, tx);
    if (!row) return null;
    return {
      row,
      organizationId: await workspaceRepository.findOrganizationId(row.workspaceId, tx),
    };
  });
  const repo = found?.row.githubRepo;
  if (!found?.organizationId || !repo?.installation) {
    throw new DirectBuildImageFailedError('repository', 'the app has no repository');
  }
  if (found.row.hostingTarget !== 'serverless') {
    throw new DirectBuildImageFailedError('repository', 'the app is not hosted on this target');
  }
  return {
    organizationId: found.organizationId,
    workspaceId: found.row.workspaceId,
    projectId: found.row.projectId,
    provider: repo.installation.provider as GitProviderId,
    installationId: repo.installation.installationId,
    owner: repo.owner,
    name: repo.name,
  };
}

async function prepare(
  input: BuildAndPushImageInput,
  deps: Required<DirectBuildImageDeps>,
): Promise<Plan> {
  const subject = await readSubject(input);
  const archiveUrl = await at('source', () => deps.archiveUrlResolver(subject.provider));
  const region = fleetRunnerRegion();
  const { image, orchestrator } = await at('container', () => ({
    image: deps.builderImage(),
    orchestrator: deps.containers(),
  }));
  if (!resolveContainerRate(orchestrator.provider, FLEET_CONTAINER_SIZE, region, deps.now())) {
    throw new DirectBuildImageFailedError('container', 'the container has no price');
  }
  const namespace = await at('namespace', () =>
    deps
      .hosting()
      .ensurePushNamespace({ repositoryId: input.projectRepositoryId, kind: 'production' }),
  );
  const login = await at('credential', () => deps.pushLogin(namespace));
  const { imageRepository } = namespace;
  return { input, subject, orchestrator, image, region, imageRepository, login, archiveUrl };
}

function attributionOf(subject: Subject, observedStartedAt: Date | null): UsageAttribution {
  return {
    orgId: subject.organizationId,
    workspaceId: subject.workspaceId,
    projectId: subject.projectId,
    repoFullName: `${subject.owner}/${subject.name}`,
    workload: WORKLOAD,
    workflowJobId: null,
    size: FLEET_CONTAINER_SIZE,
    observedStartedAt,
  };
}

async function boot(plan: Plan): Promise<ContainerHandle> {
  const { subject, input, login } = plan;
  // Resolved last, because the host's link lives for minutes.
  const sourceUrl = await at('source', () =>
    plan.archiveUrl(subject.installationId, subject.owner, subject.name, input.commitSha),
  );
  const { observedStartedAt: _unseen, ...attribution } = attributionOf(subject, null);
  return at('container', () =>
    plan.orchestrator.provision({
      ...attribution,
      image: plan.image,
      region: plan.region,
      timeoutSeconds: DIRECT_BUILD_TIMEOUT_SECONDS,
      dockerVolumeGb: DOCKER_VOLUME_GB,
      env: {
        SOURCE_URL: sourceUrl,
        IMAGE_REF: directBuildArtifactRef(plan.imageRepository, input.commitSha),
        REGISTRY: login.registry,
        REGISTRY_USERNAME: login.username,
        REGISTRY_PASSWORD: login.password,
      },
    }),
  );
}

/** Why a container is over, or null while it may go on. */
function endingOf(
  status: ContainerStatus | null,
  startedAt: Date | null,
  elapsedMs: number,
): Ending | null {
  if (status?.terminal) {
    return startedAt
      ? { reason: 'job_completed', startedAt, exitCode: status.exitCode, detail: 'it ended' }
      : {
          reason: 'provision_failed',
          startedAt,
          exitCode: status.exitCode,
          detail: 'never started',
        };
  }
  if (status && !startedAt && elapsedMs >= BOOT_DEADLINE_MS) {
    return { reason: 'provision_failed', startedAt, exitCode: null, detail: 'never started' };
  }
  if (elapsedMs >= DIRECT_BUILD_TIMEOUT_SECONDS * 1000) {
    return { reason: 'job_timed_out', startedAt, exitCode: null, detail: 'it ran out of time' };
  }
  return null;
}

/** Poll until the container is over. Never throws: a container that cannot be
 *  read is over too, so it is always torn down with a reason. */
async function watch(
  plan: Plan,
  handle: ContainerHandle,
  deps: Required<DirectBuildImageDeps>,
): Promise<Ending> {
  const bootedAt = deps.now().getTime();
  let startedAt: Date | null = null;
  let failures = 0;
  let nextCheckpoint = 0;
  for (;;) {
    const status: ContainerStatus | null = await plan.orchestrator
      .describe(handle)
      .catch(() => null);
    failures = status ? 0 : failures + 1;
    startedAt ??= status?.startedAt ?? null;
    if (failures > MAX_READ_FAILURES) {
      return { reason: 'job_timed_out', startedAt, exitCode: null, detail: 'it could not be read' };
    }
    const now = deps.now();
    if (startedAt && now.getTime() >= nextCheckpoint) {
      nextCheckpoint = now.getTime() + CHECKPOINT_MS;
      await recordContainerAccrual(
        buildContainerAccrual({
          handle,
          attribution: attributionOf(plan.subject, startedAt),
          createdAt: handle.createdAt,
          startedAt,
          observedAt: now,
        }),
      );
    }
    const ending = endingOf(status, startedAt, now.getTime() - bootedAt);
    if (ending) return ending;
    await deps.sleep(POLL_MS);
  }
}

/** Destroy the container and write down what it cost. False when it may still be
 *  running. Never throws: how the build ended is already known. */
async function tearDown(plan: Plan, handle: ContainerHandle, ending: Ending): Promise<boolean> {
  try {
    const usage = await plan.orchestrator.teardown(
      handle,
      ending.reason,
      attributionOf(plan.subject, ending.startedAt),
    );
    await recordContainerUsage(usage);
    return true;
  } catch (err) {
    console.error('[directBuildImageBuilder] could not tear down a build container', {
      containerId: handle.id,
      error: err instanceof Error ? err.name : 'unknown error',
    });
    return false;
  }
}

/** One container, inside one fleet slot. Answers how it ended. */
async function runContainer(plan: Plan, deps: Required<DirectBuildImageDeps>): Promise<Ending> {
  // A ref of its own per call: a call whose process died must not hold the next out.
  const ref = `${plan.input.projectRepositoryId}:${plan.input.commitSha}:${randomUUID()}`;
  const verdict = await fleetCeilingService.reserve(
    {
      workload: WORKLOAD,
      ref,
      ownerRef: ref,
      organizationId: plan.subject.organizationId,
      workspaceId: plan.subject.workspaceId,
      ttlSeconds: DIRECT_BUILD_SLOT_TTL_SECONDS,
      directBuild: true,
    },
    deps.now(),
  );
  if (verdict.outcome !== 'reserved') {
    const why = verdict.outcome === 'deferred' ? verdict.reason : verdict.outcome;
    throw new DirectBuildImageFailedError('container', `no room on the fleet (${why})`);
  }
  let gone = true;
  try {
    const handle = await boot(plan);
    gone = false;
    const ending = await watch(plan, handle, deps);
    gone = await tearDown(plan, handle, ending);
    return ending;
  } finally {
    if (gone) await fleetCeilingService.release(WORKLOAD, ref, ref);
  }
}

/** The stage each exit code failed at. A build that failed, a bad configuration
 *  and anything unexpected are the container's own. */
const STAGE_BY_EXIT: Readonly<Record<number, DirectBuildImageStage>> = {
  [DIRECT_BUILD_EXIT.FETCH]: 'source',
  [DIRECT_BUILD_EXIT.PUSH]: 'push',
  [DIRECT_BUILD_EXIT.CREDENTIAL_REFUSED]: 'credential',
};

function assertPushed({ exitCode, detail }: Ending): void {
  if (exitCode === DIRECT_BUILD_EXIT.PUSHED) return;
  if (exitCode === null) {
    throw new DirectBuildImageFailedError('container', `${detail}, with no exit code`);
  }
  const code = Object.entries(DIRECT_BUILD_EXIT).find(([, value]) => value === exitCode)?.[0];
  throw new DirectBuildImageFailedError(
    STAGE_BY_EXIT[exitCode] ?? 'container',
    `exit ${exitCode}${code ? ` (${code})` : ''}`,
  );
}

/**
 * Build the commit's release image and push it, tagged with the commit. Answers
 * the reference and the digest the registry holds for it, or throws
 * `DirectBuildImageFailedError`. A repeated call pushes the same tag again.
 */
export async function buildAndPushImage(
  input: BuildAndPushImageInput,
  overrides: DirectBuildImageDeps = {},
): Promise<PushedImage> {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const plan = await prepare(input, deps);
  assertPushed(await runContainer(plan, deps));
  const digest = await at('digest', () => deps.imageDigest(plan.imageRepository, input.commitSha));
  if (!digest) {
    throw new DirectBuildImageFailedError('push', 'the registry holds no image at the tag');
  }
  return { ref: directBuildArtifactRef(plan.imageRepository, input.commitSha), digest };
}
