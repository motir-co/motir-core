import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { FLEET_CONTAINER_SIZE } from '@motir/orchestrator';
import type { GenerationJob, Prisma } from '@/generated/prisma/client';
import { resolveBaseUrlTrimmed } from '@/lib/baseUrl';
import { gatewayRunUrl } from '@/lib/gateway/runKeyClient';
import {
  GenerationJobRefusedError,
  GenerationReportRejectedError,
} from '@/lib/generationJob/errors';
import {
  CONTAINER_REPORTED_CHANGE_STAGES,
  CONTAINER_REPORTED_STAGES,
  GENERATION_ENV,
  GENERATION_JOB_REASONS,
  SERVED_GENERATION_USE_CASES,
  generationJobDispatchId,
  type GenerationJobTerminalState,
} from '@/lib/generationJob/vocabulary';
import {
  GenerationManifestMissingError,
  RepositoryAlreadyManifestedError,
} from '@/lib/generation/manifestErrors';
import { decryptToken, encryptToken } from '@/lib/github/tokenCrypto';
import {
  mintRepositoryCredential,
  readDefaultBranchHeadSha,
  revokeRepositoryCredential,
} from '@/lib/github/runGitCredential';
import { RunGitCredentialUnavailableError } from '@/lib/hostedRuns/errors';
import { isHostingUseCase } from '@/lib/hosting/vocabulary';
import type { StageEventStage } from '@/lib/hosting/changeStageEvents';
import { DirectChangeError } from '@/lib/buildDirectly/errors';
import { sendEvent } from '@/lib/jobs/sendEvent';
import type {
  GenerationChangeRequestedData,
  GenerationFirstBuildRequestedData,
} from '@/lib/jobs/types';
import type { MemoizingSteps } from '@/lib/jobs/supervision/inProcessSteps';
import { hostedAgentFleetConfig } from '@/lib/orchestrator';
import { directChangeRepository } from '@/lib/repositories/directChangeRepository';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import {
  hostedAgentContainerService,
  type HostedAgentContainerOutcome,
  type HostedAgentContainerRequest,
  type HostedAgentSession,
} from '@/lib/services/hostedAgentContainerService';
import { directBuildDeployTriggerService } from '@/lib/services/directBuildDeployTriggerService';
import { directChangeService } from '@/lib/services/directChangeService';
import { directRunCreditService } from '@/lib/services/directRunCreditService';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { generationAppShellService } from '@/lib/services/generationAppShellService';
import { createGenerationStageEventRecorder } from '@/lib/services/generationStageEventService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE FIRST-BUILD GENERATION JOB (Story MOTIR-8361 · MOTIR-13155).
//
// TWO STEPS, ONE BOOT. `startFirstBuildGeneration` runs in the launch's request
// because that is the only moment the per-app gateway token exists in memory: it
// refuses or records the job, boots the container with the three secrets added
// at admission, and enqueues ONE event carrying ids and the booted session and
// nothing secret (the container service's own comment: a job payload or a step
// memo is a database row and may hold none). `runGenerationJob` is the queue
// handler: it advances that run one pass at a time, and writes the job's single
// terminal state when the container settles.
//
// ⚠️ THE ROUTE NEVER ENDS A JOB. A report fills the job row's report columns; the
// handler's settle is the one terminal write, so a report racing the settle cannot
// leave a job half-finished.

/** The container's hard kill. A first build is a few model calls and one commit. */
export const GENERATION_JOB_TIMEOUT_SECONDS = 30 * 60;

const REPORT_PATH = (jobId: string): string => `/api/generation-jobs/${jobId}/report`;

export interface StartFirstBuildInput {
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  /** The person's idea, in their words. */
  idea: string;
  /** The per-app gateway token. Reaches the container's env at admission and nowhere else. */
  gatewayToken: string;
}

/** The queue event id of a change job's supervision. */
export const GENERATION_CHANGE_JOB_ID = 'generation/change';

export interface StartChangeInput {
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  /** The confirmed change record. Its text is the change the container writes. */
  changeRecordId: string;
  /** The app's stored gateway key. Reaches the container's env at admission and nowhere else. */
  gatewayToken: string;
}

export type GenerationReport =
  | { kind: 'stage'; stage: string }
  | { kind: 'refused_paths'; paths: string[] }
  | { kind: 'result'; outcome: 'no_credit'; reason: string }
  | { kind: 'result'; outcome: 'failed'; reason: string }
  | {
      kind: 'result';
      outcome: 'succeeded';
      /** The derived use case the container was handed; it must equal the job's. */
      useCase: string;
      commitSha: string;
      entities: unknown;
      screens: unknown;
      hasMultipleDestinations: boolean;
    };

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

function tokenMatches(token: string, expectedHash: string): boolean {
  const given = Buffer.from(sha256(token), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const isTerminal = (status: GenerationJob['status']): boolean =>
  status !== 'queued' && status !== 'running';

function requestFromSession(session: HostedAgentSession): HostedAgentContainerRequest {
  return {
    dispatchId: session.dispatchId,
    runId: session.runId,
    dispatchRunId: session.dispatchRunId,
    organizationId: session.attribution.orgId,
    workspaceId: session.attribution.workspaceId,
    projectId: session.attribution.projectId,
    repoFullName: session.attribution.repoFullName,
    image: '',
    env: {},
    region: session.handle.region,
    size: session.size,
    timeoutSeconds: session.timeoutSeconds,
  };
}

function settleDetail(outcome: HostedAgentContainerOutcome): string {
  if (outcome.outcome !== 'settled') return `${outcome.outcome}: ${outcome.detail}`;
  return outcome.failureDetail ?? `the container ended (${outcome.reason})`;
}

const detailOf = (err: unknown): string =>
  err instanceof Error ? err.message.slice(0, 300) : String(err);

/**
 * Fail the job with a stated reason, in its one terminal write. Used where nothing ran.
 * A change job's record gets its failed outcome in the same transaction, so no confirmed
 * change is left naming a job that ended with no outcome. The run's credits are then fixed.
 */
async function failBeforeRun(job: GenerationJob, reason: string): Promise<void> {
  const ended = await withWorkspaceServiceContext(job.workspaceId, async (tx) => {
    const ended = await generationJobRepository.markTerminal(
      job.id,
      {
        status: 'failed',
        reason,
        repositoryState: 'unchanged',
        repositoryHeadSha: job.baseCommitSha,
        endedAt: new Date(),
      },
      tx,
    );
    if (ended && job.mode === 'change') {
      await directChangeService.recordChangeOutcome(
        job.id,
        { outcome: 'failed', commitSha: null },
        { workspaceId: job.workspaceId },
        tx,
      );
    }
    return ended;
  });
  if (ended) await recordRunCredit(job);
}

/**
 * Take a reading of what the run has cost (MOTIR-13657). Always outside a transaction, after
 * the write it follows has committed. It never throws, so it can neither stop a start nor
 * undo a settle: a reading that fails is finished by `system.direct-run-credit-sweep`.
 */
async function recordRunCredit(job: GenerationJob): Promise<void> {
  await directRunCreditService.tryRecordRunCredit({
    workspaceId: job.workspaceId,
    generationJobId: job.id,
  });
}

/** What a log line may say of a refusal or a fault: its code or its name. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'unknown';
}

/** What the change record reads for each way a change job ends. */
const CHANGE_OUTCOME = {
  succeeded: 'live',
  failed: 'failed',
  stopped_for_no_credit: 'stopped_for_no_credit',
} as const satisfies Record<GenerationJobTerminalState, string>;

interface BootJobInput {
  job: GenerationJob;
  organizationId: string;
  /** `owner/name` of the app's repository. */
  repository: string;
  /** The NON-SECRET inputs of this mode, beside the ones every job carries. */
  modeEnv: Record<string, string>;
  gatewayToken: string;
  reportToken: string;
  event: 'generation/first-build' | typeof GENERATION_CHANGE_JOB_ID;
  /** Read by the start BEFORE it created the job, so a fleet that is not configured creates none. */
  fleet: ReturnType<typeof hostedAgentFleetConfig>;
}

/**
 * Boot a created job's container and hand its supervision to the queue — the half of a
 * start a first build and a change share. The three secrets are added at admission
 * only. A boot that fails, is held or is refused, and an event that cannot be enqueued,
 * end the job `failed` with the not-booted reason and revoke the minted credential.
 */
async function bootJob(input: BootJobInput): Promise<void> {
  const { job, fleet } = input;
  // The run gets its row before anything can spend, so a boot that never returns has one too.
  await recordRunCredit(job);
  const request: HostedAgentContainerRequest = {
    dispatchId: generationJobDispatchId(job.id),
    runId: job.id,
    // A generation job has no dispatch run: the cost row is written unnamed.
    dispatchRunId: null,
    organizationId: input.organizationId,
    workspaceId: job.workspaceId,
    projectId: job.projectId,
    repoFullName: input.repository,
    image: fleet.image,
    // The NON-SECRET inputs only. No rule-pack text and no path list: the run
    // loads those from the copy's own EXTENSION_POINTS.md.
    env: {
      ...input.modeEnv,
      [GENERATION_ENV.hostingUseCase]: job.hostingUseCase,
      [GENERATION_ENV.repository]: input.repository,
      [GENERATION_ENV.reportUrl]: `${resolveBaseUrlTrimmed()}${REPORT_PATH(job.id)}`,
      [GENERATION_ENV.gatewayBaseUrl]: gatewayRunUrl(),
    },
    region: fleet.region,
    size: FLEET_CONTAINER_SIZE,
    timeoutSeconds: GENERATION_JOB_TIMEOUT_SECONDS,
    // Only a directly built app starts a generation job.
    directBuild: true,
  };

  let mintedToken: string | null = null;
  let booted;
  try {
    booted = await hostedAgentContainerService.boot(request, {
      envAtAdmission: async () => {
        const credential = await mintRepositoryCredential(job.projectRepositoryId, job.workspaceId);
        mintedToken = credential.token;
        await withWorkspaceServiceContext(job.workspaceId, (tx) =>
          generationJobRepository.setWriteCredential(job.id, encryptToken(credential.token), tx),
        );
        return {
          [GENERATION_ENV.gatewayToken]: input.gatewayToken,
          [GENERATION_ENV.reportToken]: input.reportToken,
          [GENERATION_ENV.gitToken]: credential.token,
        };
      },
    });
  } catch (err) {
    if (mintedToken) await revokeRepositoryCredential(mintedToken);
    await failBeforeRun(job, GENERATION_JOB_REASONS.notBooted(detailOf(err)));
    throw err;
  }

  if (booted.phase !== 'supervising') {
    // Held by the fleet, or refused: the start holds the only copy of the
    // gateway token, so a queued retry would have to persist it. End the job.
    const detail =
      booted.phase === 'terminal' && booted.outcome.outcome !== 'settled'
        ? booted.outcome.detail
        : 'another pass already holds this build';
    if (mintedToken) await revokeRepositoryCredential(mintedToken);
    await failBeforeRun(job, GENERATION_JOB_REASONS.notBooted(detail));
    return;
  }

  try {
    await withWorkspaceServiceContext(job.workspaceId, (tx) =>
      generationJobRepository.markRunning(job.id, new Date(), tx),
    );
    await sendEvent(
      input.event,
      {
        workspaceId: job.workspaceId,
        generationJobId: job.id,
        session: booted.session,
        idempotencyKey: generationJobDispatchId(job.id),
      },
      { strict: true },
    );
  } catch (err) {
    // A container nobody supervises spends until the reaper finds it.
    await hostedAgentContainerService.settle(booted.session, {
      done: true,
      reason: 'provision_failed',
      startedAt: null,
      exitCode: null,
      failureDetail: 'its supervision could not be started',
    });
    if (mintedToken) await revokeRepositoryCredential(mintedToken);
    await failBeforeRun(job, GENERATION_JOB_REASONS.notBooted(detailOf(err)));
    throw err;
  }
}

/** Advance the booted run one pass, then write the terminal state in its own memoized step. */
async function superviseAndSettle(
  jobRunId: string,
  data: GenerationFirstBuildRequestedData | GenerationChangeRequestedData,
  steps: MemoizingSteps,
): Promise<HostedAgentContainerOutcome> {
  const outcome = await hostedAgentContainerService.advance(
    jobRunId,
    requestFromSession(data.session),
    { steps, booted: data.session },
  );
  await steps.run(`generation-job:${data.generationJobId}:settle`, () =>
    generationJobService.settleJob(data.workspaceId, data.generationJobId, settleDetail(outcome)),
  );
  return outcome;
}

/**
 * Ask for the deploy of a change that has just been written. Runs AFTER the settle's
 * transaction closed: the ask opens its own. Never throws — whatever refuses or fails is
 * logged by ids and a code, and the job stays succeeded.
 */
async function askDeployForChange(
  job: GenerationJob,
  commitSha: string,
  requestedByUserId: string | null,
): Promise<void> {
  const ids = { generationJobId: job.id, projectRepositoryId: job.projectRepositoryId };
  try {
    if (requestedByUserId === null) throw new DirectChangeError('change_not_found');
    const deploy = await directBuildDeployTriggerService.requestDeployForFinishedChange({
      workspaceId: job.workspaceId,
      projectRepositoryId: job.projectRepositoryId,
      commitSha,
      requestedByUserId,
    });
    if (!deploy) {
      console.warn('[generationJobService] no deploy was asked for a finished change', {
        ...ids,
        code: 'not_build_directly',
      });
    }
  } catch (error) {
    console.error('[generationJobService] the deploy of a finished change was not asked for', {
      ...ids,
      code: codeOf(error),
    });
  }
}

async function revokeStoredCredential(ciphertext: string | null): Promise<void> {
  if (!ciphertext) return;
  try {
    await revokeRepositoryCredential(decryptToken(ciphertext));
  } catch {
    // GitHub's own one-hour expiry is the backstop.
  }
}

async function applyAppShellFlag(workspaceId: string, job: GenerationJob): Promise<void> {
  const result = await generationAppShellService.applyForSucceededJob({
    workspaceId,
    projectRepositoryId: job.projectRepositoryId,
    hasMultipleDestinations: job.hasMultipleDestinations,
  });
  if (result.outcome === 'failed') {
    console.warn(
      `generation job ${job.id}: the app shell flag was not set for repository ${job.projectRepositoryId} (${result.code})`,
    );
  }
}

export const generationJobService = {
  /**
   * Start a repository's first build. Refuses — writing nothing, booting nothing,
   * enqueuing nothing — when the repository row carries no use case, one the
   * generator does not serve, a manifest from an earlier build, or a default
   * branch an earlier job moved. THE USE CASE IS THE REPOSITORY ROW'S AND ONLY
   * ITS: no argument picks one.
   */
  async startFirstBuildGeneration(
    input: StartFirstBuildInput,
  ): Promise<{ generationJobId: string }> {
    const row = await withWorkspaceServiceContext(input.workspaceId, (tx) =>
      projectRepoRepository.findById(input.projectRepositoryId, input.workspaceId, tx),
    );
    if (!row) {
      throw new RunGitCredentialUnavailableError(
        'no_repository',
        'the repository is not in this workspace',
      );
    }
    const useCase: string | null = row.hostingUseCase;
    if (useCase === null || useCase === '') {
      throw new GenerationJobRefusedError(
        'no_use_case',
        'This repository has no hosting use case, so there are no rules to build it with.',
      );
    }
    if (
      !isHostingUseCase(useCase) ||
      !(SERVED_GENERATION_USE_CASES as readonly string[]).includes(useCase)
    ) {
      throw new GenerationJobRefusedError(
        'use_case_not_served',
        `The hosting use case "${useCase}" is not one the generator builds.`,
      );
    }
    const hostingUseCase = useCase as (typeof SERVED_GENERATION_USE_CASES)[number];

    try {
      await generationManifestService.assertRepositoryHasNoManifest(
        input.workspaceId,
        input.projectRepositoryId,
      );
    } catch (err) {
      if (err instanceof RepositoryAlreadyManifestedError) {
        throw new GenerationJobRefusedError('already_manifested', err.reason);
      }
      throw err;
    }
    const latest = await withWorkspaceServiceContext(input.workspaceId, (tx) =>
      generationJobRepository.findLatestByRepository(input.projectRepositoryId, tx),
    );
    if (latest?.repositoryState === 'moved') {
      throw new GenerationJobRefusedError(
        'already_generated',
        'An earlier build already changed this repository, so a first build cannot run on it again.',
      );
    }

    const baseCommitSha = await readDefaultBranchHeadSha(
      input.projectRepositoryId,
      input.workspaceId,
    );
    const workspace = await withWorkspaceServiceContext(input.workspaceId, (tx) =>
      workspaceRepository.findByIdInTx(input.workspaceId, tx),
    );
    if (!workspace) {
      throw new RunGitCredentialUnavailableError('no_repository', 'the workspace is not readable');
    }
    const fleet = hostedAgentFleetConfig();

    // `<workspaceId>.<secret>`: the report route binds the workspace from the bearer.
    const reportToken = `${input.workspaceId}.${randomBytes(32).toString('base64url')}`;
    const job = await withWorkspaceServiceContext(input.workspaceId, (tx) =>
      generationJobRepository.create(
        {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          projectRepositoryId: input.projectRepositoryId,
          hostingUseCase,
          baseCommitSha,
          reportTokenHash: sha256(reportToken),
        },
        tx,
      ),
    );

    await bootJob({
      job,
      organizationId: workspace.organizationId,
      repository: `${row.githubRepo?.owner ?? ''}/${row.githubRepo?.name ?? ''}`,
      modeEnv: { [GENERATION_ENV.idea]: input.idea },
      gatewayToken: input.gatewayToken,
      reportToken,
      event: 'generation/first-build',
      fleet,
    });
    return { generationJobId: job.id };
  },

  /**
   * Start one change to a directly built app (MOTIR-13580). Refuses — writing nothing,
   * booting nothing, enqueuing nothing — when the repository holds no manifest from a
   * first build, when the manifest's use case is not one the generator serves, or when
   * a change for the repository is already queued or running. That last read sits
   * behind the repository row's lock in the transaction that creates the job, so two
   * concurrent starts make one job and one refusal.
   *
   * The job is created in `change` mode under the manifest's use case and attached to
   * the confirmed change record in that same transaction. The container is handed the
   * change text and the stored manifest, and no idea.
   */
  async startChangeGeneration(input: StartChangeInput): Promise<{ generationJobId: string }> {
    const row = await withWorkspaceServiceContext(input.workspaceId, (tx) =>
      projectRepoRepository.findById(input.projectRepositoryId, input.workspaceId, tx),
    );
    if (!row) {
      throw new RunGitCredentialUnavailableError(
        'no_repository',
        'the repository is not in this workspace',
      );
    }
    const manifest = await generationManifestService.findByRepository(
      input.workspaceId,
      input.projectRepositoryId,
    );
    if (!manifest) {
      throw new GenerationJobRefusedError(
        'no_manifest',
        'This app has no manifest from a first build, so there is nothing to change yet.',
      );
    }
    const useCase: string = manifest.hostingUseCase;
    if (!(SERVED_GENERATION_USE_CASES as readonly string[]).includes(useCase)) {
      throw new GenerationJobRefusedError(
        'use_case_not_served',
        `The hosting use case "${useCase}" is not one the generator builds.`,
      );
    }
    const hostingUseCase = useCase as (typeof SERVED_GENERATION_USE_CASES)[number];

    const baseCommitSha = await readDefaultBranchHeadSha(
      input.projectRepositoryId,
      input.workspaceId,
    );
    const workspace = await withWorkspaceServiceContext(input.workspaceId, (tx) =>
      workspaceRepository.findByIdInTx(input.workspaceId, tx),
    );
    if (!workspace) {
      throw new RunGitCredentialUnavailableError('no_repository', 'the workspace is not readable');
    }
    const fleet = hostedAgentFleetConfig();

    const reportToken = `${input.workspaceId}.${randomBytes(32).toString('base64url')}`;
    const { job, changeText } = await withWorkspaceServiceContext(input.workspaceId, async (tx) => {
      await projectRepoRepository.lockById(input.projectRepositoryId, tx);
      const running = await generationJobRepository.findRunningChangeByRepository(
        input.projectRepositoryId,
        tx,
      );
      if (running) {
        throw new GenerationJobRefusedError(
          'change_already_running',
          'A change to this app is already being written.',
        );
      }
      const record = await directChangeRepository.findById(input.changeRecordId, tx);
      if (!record || record.projectRepositoryId !== input.projectRepositoryId) {
        throw new DirectChangeError('change_not_found');
      }
      const created = await generationJobRepository.create(
        {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          projectRepositoryId: input.projectRepositoryId,
          hostingUseCase,
          baseCommitSha,
          reportTokenHash: sha256(reportToken),
          mode: 'change',
        },
        tx,
      );
      // Guarded: a record that already names a job is left as it stands.
      await directChangeService.attachChangeJob(
        record.id,
        created.id,
        { workspaceId: input.workspaceId },
        tx,
      );
      return { job: created, changeText: record.changeText };
    });

    await bootJob({
      job,
      organizationId: workspace.organizationId,
      repository: `${row.githubRepo?.owner ?? ''}/${row.githubRepo?.name ?? ''}`,
      modeEnv: {
        [GENERATION_ENV.changeText]: changeText,
        [GENERATION_ENV.changeManifest]: JSON.stringify({
          hostingUseCase,
          entities: manifest.entities,
          screens: manifest.screens,
        }),
      },
      gatewayToken: input.gatewayToken,
      reportToken,
      event: GENERATION_CHANGE_JOB_ID,
      fleet,
    });
    return { generationJobId: job.id };
  },

  /**
   * The queue handler's body: append `reading_idea` once, advance the booted run
   * one pass (it defers until the container settles), then write the terminal
   * state in its own memoized step.
   */
  async runGenerationJob(
    jobRunId: string,
    data: GenerationFirstBuildRequestedData,
    options: { steps: MemoizingSteps },
  ): Promise<HostedAgentContainerOutcome> {
    const { steps } = options;
    const recorder = createGenerationStageEventRecorder(data.workspaceId, data.generationJobId);
    await steps.run(`generation-job:${data.generationJobId}:reading-idea`, () =>
      recorder.append('reading_idea'),
    );
    return superviseAndSettle(jobRunId, data, steps);
  },

  /**
   * The `generation/change` handler's body. It appends no stage of its own — a change's
   * stream carries only the stages its container reports — advances the booted run one
   * pass, then writes the terminal state under the same memoized settle step.
   */
  async runChangeGenerationJob(
    jobRunId: string,
    data: GenerationChangeRequestedData,
    options: { steps: MemoizingSteps },
  ): Promise<HostedAgentContainerOutcome> {
    return superviseAndSettle(jobRunId, data, options.steps);
  },

  /**
   * Settle a change job whose queue run died or ran out of its one attempt, from the
   * worker's terminal-failure hook. The job goes through the one settle: with nothing
   * reported it ends `failed`, its change record gets the failed outcome and a null
   * commit, and its write credential is revoked, so the app's next change can start. A
   * second call finds the job ended and writes nothing. Any other event is left alone.
   */
  async settleDeadChangeRun(run: { jobId: string }, payload: unknown): Promise<void> {
    if (run.jobId !== GENERATION_CHANGE_JOB_ID) return;
    const { workspaceId, generationJobId } = payload as GenerationChangeRequestedData;
    await this.settleJob(workspaceId, generationJobId, 'the run that was carrying it ended');
  },

  /**
   * THE ONE TERMINAL WRITE. What the container reported decides the state; a
   * settle with no reported result is a `failed` that records where the
   * repository stands, read from git against the head recorded before the boot.
   * Idempotent: a job that has ended is left as it is. Returns the state it ended in.
   */
  async settleJob(
    workspaceId: string,
    generationJobId: string,
    detail: string,
  ): Promise<GenerationJobTerminalState | null> {
    const job = await withWorkspaceServiceContext(workspaceId, (tx) =>
      generationJobRepository.findById(generationJobId, tx),
    );
    if (!job) return null;
    if (isTerminal(job.status)) return job.status as GenerationJobTerminalState;

    let status: GenerationJobTerminalState;
    let reason: string | null = null;
    let repositoryState: 'unchanged' | 'moved' | 'unverified' = 'unchanged';
    let repositoryHeadSha: string | null = job.baseCommitSha;
    if (job.commitSha) {
      status = 'succeeded';
      repositoryState = 'moved';
      repositoryHeadSha = job.commitSha;
    } else if (job.noCredit) {
      status = 'stopped_for_no_credit';
      reason = GENERATION_JOB_REASONS.stoppedForNoCredit;
    } else if (job.refusedPaths.length > 0) {
      // The path guard refuses before any write, so the repository is as it was.
      status = 'failed';
      reason = GENERATION_JOB_REASONS.refusedPaths(job.refusedPaths);
    } else {
      status = 'failed';
      // The container's own reason when it reported a failure, else the settle's.
      reason = job.reason ?? GENERATION_JOB_REASONS.noResult(detail);
      try {
        const head = await readDefaultBranchHeadSha(job.projectRepositoryId, workspaceId);
        repositoryHeadSha = head;
        repositoryState = head === job.baseCommitSha ? 'unchanged' : 'moved';
      } catch {
        repositoryHeadSha = null;
        repositoryState = 'unverified';
      }
    }

    const terminal = { status, reason, repositoryState, repositoryHeadSha, endedAt: new Date() };
    if (job.mode === 'change') {
      // A change's stream carries only its container's stages, so nothing is appended.
      // The change record gets its outcome in the terminal write's own transaction.
      const settled = await withWorkspaceServiceContext(workspaceId, async (tx) => {
        const moved = await generationJobRepository.markTerminal(job.id, terminal, tx);
        if (!moved) return null;
        const change = await directChangeService.recordChangeOutcome(
          job.id,
          {
            outcome: CHANGE_OUTCOME[status],
            commitSha: status === 'succeeded' ? job.commitSha : null,
          },
          { workspaceId },
          tx,
        );
        return { requestedByUserId: change?.requestedByUserId ?? null };
      });
      if (settled) {
        await revokeStoredCredential(job.writeCredentialCiphertext);
        if (status === 'succeeded' && job.commitSha) {
          await applyAppShellFlag(workspaceId, job);
          // After the terminal write committed: the ask opens its own transaction.
          await askDeployForChange(job, job.commitSha, settled.requestedByUserId);
        }
        await recordRunCredit(job);
      }
      return status;
    }

    // A succeeded build's app goes online by itself. Its deploy is asked for in the settle's
    // own transaction, so no page reads the build as succeeded without it; the ask never
    // fails the settle. Prepared first: resolving the event can take seconds.
    const deployEvent =
      status === 'succeeded' ? await directBuildDeployTriggerService.prepareForSettle() : null;
    const ended = await withWorkspaceServiceContext(workspaceId, async (tx) => {
      const moved = await generationJobRepository.markTerminal(job.id, terminal, tx);
      if (moved) {
        await createGenerationStageEventRecorder(workspaceId, job.id).append('finishing', tx);
        if (deployEvent) {
          await directBuildDeployTriggerService.requestDeployForSucceededGeneration(
            { workspaceId, generationJobId: job.id },
            deployEvent,
            tx,
          );
        }
      }
      return moved;
    });
    if (ended) {
      await revokeStoredCredential(job.writeCredentialCiphertext);
      // Only the call that moved the job to succeeded reaches the shell flag, so a second
      // settle or a repeated queue pass never writes it again. A failure here is logged
      // by ids and a code and leaves the settled state alone.
      if (status === 'succeeded') await applyAppShellFlag(workspaceId, job);
      await recordRunCredit(job);
    }
    return status;
  },

  /** Authenticate a report: the job exists, the bearer is its token, and it is running. */
  async authenticateReport(
    generationJobId: string,
    workspaceId: string,
    token: string | null,
  ): Promise<GenerationJob> {
    const job = await withWorkspaceServiceContext(workspaceId, (tx) =>
      generationJobRepository.findById(generationJobId, tx),
    );
    if (!job) throw new GenerationReportRejectedError('job_not_found', 'No such generation job.');
    if (!token || !tokenMatches(token, job.reportTokenHash)) {
      throw new GenerationReportRejectedError('token_invalid', 'The report token is not valid.');
    }
    if (job.status !== 'running') {
      throw new GenerationReportRejectedError(
        'job_not_running',
        'This generation job is not running.',
      );
    }
    return job;
  },

  /** Accept one report from the container. Writes the report columns and never a terminal state. */
  async acceptReport(job: GenerationJob, report: GenerationReport): Promise<void> {
    const workspaceId = job.workspaceId;
    if (report.kind === 'stage') {
      const stage = report.stage;
      // Each mode reports its own stages; the other mode's are refused.
      const reported: readonly string[] =
        job.mode === 'change' ? CONTAINER_REPORTED_CHANGE_STAGES : CONTAINER_REPORTED_STAGES;
      if (!reported.includes(stage)) {
        throw new GenerationReportRejectedError(
          'report_invalid',
          'That stage is not one the build reports.',
        );
      }
      await withWorkspaceServiceContext(workspaceId, async (tx) => {
        await assertRunning(job.id, tx);
        await createGenerationStageEventRecorder(workspaceId, job.id).append(
          stage as StageEventStage,
          tx,
        );
      });
      return;
    }
    if (report.kind === 'refused_paths') {
      if (
        !Array.isArray(report.paths) ||
        report.paths.length === 0 ||
        report.paths.some((p) => typeof p !== 'string' || p === '')
      ) {
        throw new GenerationReportRejectedError(
          'report_invalid',
          'A refused-paths report names at least one path.',
        );
      }
      await withWorkspaceServiceContext(workspaceId, async (tx) => {
        await assertRunning(job.id, tx);
        await generationJobRepository.recordReport(job.id, { refusedPaths: report.paths }, tx);
      });
      return;
    }
    if (report.outcome === 'no_credit') {
      await withWorkspaceServiceContext(workspaceId, async (tx) => {
        await assertRunning(job.id, tx);
        await generationJobRepository.recordReport(job.id, { noCredit: true }, tx);
      });
      return;
    }
    if (report.outcome === 'failed') {
      if (typeof report.reason !== 'string' || report.reason.trim() === '') {
        throw new GenerationReportRejectedError(
          'report_invalid',
          'A failed result carries the reason it failed.',
        );
      }
      await withWorkspaceServiceContext(workspaceId, async (tx) => {
        await assertRunning(job.id, tx);
        await generationJobRepository.recordReport(job.id, { reason: report.reason }, tx);
      });
      return;
    }
    const result = report;
    if (
      typeof result.commitSha !== 'string' ||
      result.commitSha === '' ||
      typeof result.hasMultipleDestinations !== 'boolean'
    ) {
      throw new GenerationReportRejectedError(
        'report_invalid',
        'A result report carries the commit and whether the app has more than one destination.',
      );
    }
    if (result.useCase !== job.hostingUseCase) {
      throw new GenerationReportRejectedError(
        'report_invalid',
        'The result names a hosting use case other than the one this build was started under.',
      );
    }
    // The manifest first: it validates the entries before anything is written to the job
    // row. A first build refuses a repository that already has one; a change writes the
    // repository's own row in place and refuses one that has none.
    try {
      if (job.mode === 'change') {
        await generationManifestService.updateManifestInPlace({
          workspaceId,
          projectRepositoryId: job.projectRepositoryId,
          entities: result.entities,
          screens: result.screens,
        });
      } else {
        await generationManifestService.recordManifest({
          workspaceId,
          projectId: job.projectId,
          projectRepositoryId: job.projectRepositoryId,
          hostingUseCase: job.hostingUseCase,
          entities: result.entities as never,
          screens: result.screens as never,
        });
      }
    } catch (err) {
      if (err instanceof RepositoryAlreadyManifestedError) {
        throw new GenerationReportRejectedError('report_invalid', err.reason);
      }
      if (err instanceof GenerationManifestMissingError) {
        throw new GenerationReportRejectedError('report_invalid', err.message);
      }
      if (err instanceof Error && err.name === 'GenerationManifestInvalidError') {
        throw new GenerationReportRejectedError('report_invalid', err.message);
      }
      throw err;
    }
    await withWorkspaceServiceContext(workspaceId, (tx) =>
      generationJobRepository.recordReport(
        job.id,
        {
          commitSha: result.commitSha,
          entities: result.entities as Prisma.InputJsonValue,
          screens: result.screens as Prisma.InputJsonValue,
          hasMultipleDestinations: result.hasMultipleDestinations,
        },
        tx,
      ),
    );
  },
};

/** A report that arrives after the job ended is refused, not applied. */
async function assertRunning(jobId: string, tx: Prisma.TransactionClient): Promise<void> {
  const current = await generationJobRepository.findById(jobId, tx);
  if (!current || current.status !== 'running') {
    throw new GenerationReportRejectedError(
      'job_not_running',
      'This generation job is not running.',
    );
  }
}
