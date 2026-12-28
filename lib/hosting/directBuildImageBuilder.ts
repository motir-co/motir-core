import { randomUUID } from 'node:crypto';
import {
  awsManagementCredentials,
  buildContainerAccrual,
  FLEET_CONTAINER_SIZE,
  OrchestratorNotConfiguredError,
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
import { INSTALL_FLEET_SHARD_ID, installFleetConfig } from '@/lib/ciFleet/installFleet';
import { getGitProvider, requireRepoTarballUrlResolver } from '@/lib/git';
import type { GitProviderId } from '@/lib/git/types';
import {
  DIRECT_BUILD_EXIT,
  DIRECT_BUILD_SLOT_TTL_SECONDS,
  DIRECT_BUILD_TIMEOUT_SECONDS,
  directBuildArtifactRef,
  directBuildImage,
} from '@/lib/hosting/directBuildImage';
import {
  DirectBuildImageFailedError,
  DirectBuildImageNoRoomError,
  type DirectBuildImageStage,
} from '@/lib/hosting/errors';
import {
  fleetRunnerRegion,
  getHostingDeployPort,
  recordContainerAccrual,
  recordContainerUsage,
} from '@/lib/orchestrator';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { fleetCeilingService, type FleetSlotVerdict } from '@/lib/services/fleetCeilingService';
import { classifyProvisionRefusal } from '@/lib/services/fleetShardAdmissionService';
import { fleetShardOrchestratorService } from '@/lib/services/fleetShardOrchestratorService';
import { fleetShardService } from '@/lib/services/fleetShardService';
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
// WHERE IT RUNS is admission's answer (MOTIR-13510), read from its fleet slot: an
// account of the CI runner's pool, the install fleet, or — with the CI runner's
// switch on Fly — the process-wide fleet. An account that is full or down moves the
// build to the next one. When none has room, the refusal is a
// `DirectBuildImageNoRoomError`, which the deploy's job waits out and asks again.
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
/** How long an ended machine's exit code may take to be readable: EC2 posts a
 *  machine's console a few minutes after it ends. Waited out only by a build the
 *  registry holds nothing of, to name what failed. */
const EXIT_CODE_WAIT_MS = 240_000;
const EXIT_CODE_POLL_MS = 15_000;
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

/** One place a build can run. */
export interface Placement {
  readonly orchestrator: ContainerOrchestrator;
  readonly region: string;
}

export interface DirectBuildImageDeps {
  /** The fleet a slot's account resolves to: an account id, the install fleet's
   *  pseudo-account id, or null for the process-wide fleet. */
  readonly placement?: (shardId: string | null) => Promise<Placement>;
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

async function resolvePlacement(shardId: string | null): Promise<Placement> {
  const orchestrator = await fleetShardOrchestratorService.forShard(shardId);
  if (shardId === null) return { orchestrator, region: fleetRunnerRegion() };
  if (shardId === INSTALL_FLEET_SHARD_ID) {
    return { orchestrator, region: installFleetConfig().region };
  }
  const shard = await fleetShardService.getShard(shardId);
  const region = shard.aws?.region ?? shard.fly?.region;
  if (!region) {
    throw new OrchestratorNotConfiguredError(`fleet account ${shardId} names no region`);
  }
  return { orchestrator, region };
}

const DEFAULT_DEPS: Required<DirectBuildImageDeps> = {
  placement: resolvePlacement,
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

/** What is known before a slot is taken. */
interface Plan {
  readonly input: BuildAndPushImageInput;
  readonly subject: Subject;
  readonly image: string;
  readonly archiveUrl: ArchiveUrlResolver;
}

/** Where the image goes, and who may put it there. */
interface Destination {
  readonly imageRepository: string;
  readonly login: ServerlessRegistryLogin;
}

/** A container that was booted, and the fleet it is on. */
interface Booted {
  readonly orchestrator: ContainerOrchestrator;
  readonly handle: ContainerHandle;
}

/** This build's fleet slot. */
interface Slot {
  readonly ref: string;
  /** The account it is on: null is the process-wide fleet. */
  readonly shardId: string | null;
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
  const image = await at('container', () => deps.builderImage());
  return { input, subject, image, archiveUrl };
}

/** The fleet a slot's account names, refused when nothing there has a price. */
async function placeOn(
  shardId: string | null,
  deps: Required<DirectBuildImageDeps>,
): Promise<Placement> {
  const placement = await at('container', () => deps.placement(shardId));
  const { orchestrator, region } = placement;
  if (!resolveContainerRate(orchestrator.provider, FLEET_CONTAINER_SIZE, region, deps.now())) {
    throw new DirectBuildImageFailedError('container', 'the container has no price');
  }
  return placement;
}

async function destinationOf(
  { input }: Plan,
  deps: Required<DirectBuildImageDeps>,
): Promise<Destination> {
  const namespace = await at('namespace', () =>
    deps
      .hosting()
      .ensurePushNamespace({ repositoryId: input.projectRepositoryId, kind: 'production' }),
  );
  const login = await at('credential', () => deps.pushLogin(namespace));
  return { imageRepository: namespace.imageRepository, login };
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

/**
 * Boot the one container, moving on when an ACCOUNT refuses it for capacity or an
 * outage, as a hosted run does: the slot is re-pointed under the admission lock to
 * the next account not tried. The install fleet and the process-wide fleet have no
 * other account to move to.
 */
async function boot(
  plan: Plan,
  { imageRepository, login }: Destination,
  slot: Slot,
  first: Placement,
  deps: Required<DirectBuildImageDeps>,
): Promise<Booted> {
  const { subject, input } = plan;
  // Resolved last, because the host's link lives for minutes.
  const sourceUrl = await at('source', () =>
    plan.archiveUrl(subject.installationId, subject.owner, subject.name, input.commitSha),
  );
  const { observedStartedAt: _unseen, ...attribution } = attributionOf(subject, null);
  const spec = {
    ...attribution,
    image: plan.image,
    timeoutSeconds: DIRECT_BUILD_TIMEOUT_SECONDS,
    dockerVolumeGb: DOCKER_VOLUME_GB,
    env: {
      SOURCE_URL: sourceUrl,
      IMAGE_REF: directBuildArtifactRef(imageRepository, input.commitSha),
      REGISTRY: login.registry,
      REGISTRY_USERNAME: login.username,
      REGISTRY_PASSWORD: login.password,
    },
  };
  const tried = new Set<string>();
  let { orchestrator, region } = first;
  let { shardId } = slot;
  for (;;) {
    try {
      return { orchestrator, handle: await orchestrator.provision({ ...spec, region }) };
    } catch (err) {
      const reason = classifyProvisionRefusal(err);
      const name = err instanceof Error ? err.name : 'unknown error';
      if (reason === 'job_fault') {
        throw new DirectBuildImageFailedError('container', name, { cause: err });
      }
      if (shardId === null || shardId === INSTALL_FLEET_SHARD_ID) {
        // A fleet nobody configured never gets room, so it is not worth waiting for.
        throw err instanceof OrchestratorNotConfiguredError
          ? new DirectBuildImageFailedError('container', name, { cause: err })
          : new DirectBuildImageNoRoomError(reason, { cause: err });
      }
      tried.add(shardId);
      console.warn('[directBuildImageBuilder] an account refused the boot — moving the build', {
        shardId,
        reason,
        error: name,
      });
      const refused = shardId;
      shardId = await at('container', () =>
        fleetCeilingService.moveSlotAfterRefusal(
          {
            workload: WORKLOAD,
            ref: slot.ref,
            ownerRef: slot.ref,
            organizationId: subject.organizationId,
          },
          refused,
          reason,
          tried,
          deps.now(),
        ),
      );
      if (shardId === null) throw new DirectBuildImageNoRoomError('shard_capacity', { cause: err });
      ({ orchestrator, region } = await placeOn(shardId, deps));
    }
  }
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
  { orchestrator, handle }: Booted,
  deps: Required<DirectBuildImageDeps>,
): Promise<Ending> {
  const bootedAt = deps.now().getTime();
  let startedAt: Date | null = null;
  let failures = 0;
  let nextCheckpoint = 0;
  for (;;) {
    const status: ContainerStatus | null = await orchestrator.describe(handle).catch(() => null);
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
async function tearDown(
  plan: Plan,
  { orchestrator, handle }: Booted,
  ending: Ending,
): Promise<boolean> {
  try {
    const usage = await orchestrator.teardown(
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

/** The deferrals that pass by themselves. Any other says the organisation may not
 *  run this at all, which waiting does not change. */
const PASSING_DEFERRALS: ReadonlySet<string> = new Set([
  'shard_capacity',
  'plan_cap',
  'plan_unknown',
  'gate_unavailable',
  'fleet_ceiling',
]);

function refusedSlot(verdict: Exclude<FleetSlotVerdict, { outcome: 'reserved' }>) {
  const why = verdict.outcome === 'deferred' ? verdict.reason : verdict.outcome;
  return PASSING_DEFERRALS.has(why)
    ? new DirectBuildImageNoRoomError(why)
    : new DirectBuildImageFailedError('container', `no slot on the fleet (${why})`);
}

/** One container, inside one fleet slot. Answers how it ended, and where. */
async function runContainer(
  plan: Plan,
  deps: Required<DirectBuildImageDeps>,
): Promise<{ ending: Ending; booted: Booted; imageRepository: string }> {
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
  if (verdict.outcome !== 'reserved') throw refusedSlot(verdict);
  let gone = true;
  try {
    const shardId = verdict.installFleet ? INSTALL_FLEET_SHARD_ID : verdict.fleetShardId;
    const placement = await placeOn(shardId, deps);
    const destination = await destinationOf(plan, deps);
    const booted = await boot(plan, destination, { ref, shardId }, placement, deps);
    gone = false;
    const ending = await watch(plan, booted, deps);
    gone = await tearDown(plan, booted, ending);
    return { ending, booted, imageRepository: destination.imageRepository };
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

/** Ask an ended container for its exit code again, until it is known or the wait is
 *  over. Null when it never came. */
async function awaitExitCode(
  { orchestrator, handle }: Booted,
  deps: Required<DirectBuildImageDeps>,
): Promise<number | null> {
  const until = deps.now().getTime() + EXIT_CODE_WAIT_MS;
  while (deps.now().getTime() < until) {
    await deps.sleep(EXIT_CODE_POLL_MS);
    const status = await orchestrator.describe(handle).catch(() => null);
    if (status && status.exitCode !== null) return status.exitCode;
  }
  return null;
}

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
  const { ending, booted, imageRepository } = await runContainer(plan, deps);
  // A container that ran to its end and whose code is still to come is judged by
  // the registry first: a build that pushed waits for nothing.
  const codeToCome =
    ending.reason === 'job_completed' && ending.exitCode === null && booted.handle.reportsExitCode;
  if (!codeToCome) assertPushed(ending);
  const digest = await at('digest', () => deps.imageDigest(imageRepository, input.commitSha));
  if (!digest) {
    if (codeToCome) {
      assertPushed({ ...ending, exitCode: await awaitExitCode(booted, deps) });
    }
    throw new DirectBuildImageFailedError('push', 'the registry holds no image at the tag');
  }
  return { ref: directBuildArtifactRef(imageRepository, input.commitSha), digest };
}
