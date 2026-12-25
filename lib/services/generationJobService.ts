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
  CONTAINER_REPORTED_STAGES,
  GENERATION_ENV,
  GENERATION_JOB_REASONS,
  SERVED_GENERATION_USE_CASES,
  generationJobDispatchId,
  type GenerationJobTerminalState,
} from '@/lib/generationJob/vocabulary';
import { RepositoryAlreadyManifestedError } from '@/lib/generation/manifestErrors';
import { decryptToken, encryptToken } from '@/lib/github/tokenCrypto';
import {
  mintRepositoryCredential,
  readDefaultBranchHeadSha,
  revokeRepositoryCredential,
} from '@/lib/github/runGitCredential';
import { RunGitCredentialUnavailableError } from '@/lib/hostedRuns/errors';
import { isHostingUseCase } from '@/lib/hosting/vocabulary';
import type { GenerationStage } from '@/lib/hosting/generationStageEvents';
import { sendEvent } from '@/lib/jobs/sendEvent';
import type { GenerationFirstBuildRequestedData } from '@/lib/jobs/types';
import type { MemoizingSteps } from '@/lib/jobs/supervision/inProcessSteps';
import { hostedAgentFleetConfig } from '@/lib/orchestrator';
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

/** Fail the job with a stated reason, in its one terminal write. Used where nothing ran. */
async function failBeforeRun(job: GenerationJob, reason: string): Promise<void> {
  await withWorkspaceServiceContext(job.workspaceId, (tx) =>
    generationJobRepository.markTerminal(
      job.id,
      {
        status: 'failed',
        reason,
        repositoryState: 'unchanged',
        repositoryHeadSha: job.baseCommitSha,
        endedAt: new Date(),
      },
      tx,
    ),
  );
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

    const repository = `${row.githubRepo?.owner ?? ''}/${row.githubRepo?.name ?? ''}`;
    const request: HostedAgentContainerRequest = {
      dispatchId: generationJobDispatchId(job.id),
      runId: job.id,
      // A generation job has no dispatch run: the cost row is written unnamed.
      dispatchRunId: null,
      organizationId: workspace.organizationId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      repoFullName: repository,
      image: fleet.image,
      // The NON-SECRET inputs only. No rule-pack text and no path list: the run
      // loads those from the copy's own EXTENSION_POINTS.md.
      env: {
        [GENERATION_ENV.idea]: input.idea,
        [GENERATION_ENV.hostingUseCase]: hostingUseCase,
        [GENERATION_ENV.repository]: repository,
        [GENERATION_ENV.reportUrl]: `${resolveBaseUrlTrimmed()}${REPORT_PATH(job.id)}`,
        [GENERATION_ENV.gatewayBaseUrl]: gatewayRunUrl(),
      },
      region: fleet.region,
      size: FLEET_CONTAINER_SIZE,
      timeoutSeconds: GENERATION_JOB_TIMEOUT_SECONDS,
      // Only a direct build's launch starts a generation job.
      directBuild: true,
    };

    let mintedToken: string | null = null;
    let booted;
    try {
      booted = await hostedAgentContainerService.boot(request, {
        envAtAdmission: async () => {
          const credential = await mintRepositoryCredential(
            input.projectRepositoryId,
            input.workspaceId,
          );
          mintedToken = credential.token;
          await withWorkspaceServiceContext(input.workspaceId, (tx) =>
            generationJobRepository.setWriteCredential(job.id, encryptToken(credential.token), tx),
          );
          return {
            [GENERATION_ENV.gatewayToken]: input.gatewayToken,
            [GENERATION_ENV.reportToken]: reportToken,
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
      return { generationJobId: job.id };
    }

    try {
      await withWorkspaceServiceContext(input.workspaceId, (tx) =>
        generationJobRepository.markRunning(job.id, new Date(), tx),
      );
      await sendEvent(
        'generation/first-build',
        {
          workspaceId: input.workspaceId,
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
    const outcome = await hostedAgentContainerService.advance(
      jobRunId,
      requestFromSession(data.session),
      { steps, booted: data.session },
    );
    await steps.run(`generation-job:${data.generationJobId}:settle`, () =>
      this.settleJob(data.workspaceId, data.generationJobId, settleDetail(outcome)),
    );
    return outcome;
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

    // A succeeded build's app goes online by itself. Its deploy is asked for in the settle's
    // own transaction, so no page reads the build as succeeded without it; the ask never
    // fails the settle. Prepared first: resolving the event can take seconds.
    const deployEvent =
      status === 'succeeded' ? await directBuildDeployTriggerService.prepareForSettle() : null;
    const ended = await withWorkspaceServiceContext(workspaceId, async (tx) => {
      const moved = await generationJobRepository.markTerminal(
        job.id,
        { status, reason, repositoryState, repositoryHeadSha, endedAt: new Date() },
        tx,
      );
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
      if (!(CONTAINER_REPORTED_STAGES as readonly string[]).includes(stage)) {
        throw new GenerationReportRejectedError(
          'report_invalid',
          'That stage is not one the build reports.',
        );
      }
      await withWorkspaceServiceContext(workspaceId, async (tx) => {
        await assertRunning(job.id, tx);
        await createGenerationStageEventRecorder(workspaceId, job.id).append(
          stage as GenerationStage,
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
    // The manifest first: it validates the entries and refuses a repository that
    // already has one before anything is written to the job row.
    try {
      await generationManifestService.recordManifest({
        workspaceId,
        projectId: job.projectId,
        projectRepositoryId: job.projectRepositoryId,
        hostingUseCase: job.hostingUseCase,
        entities: result.entities as never,
        screens: result.screens as never,
      });
    } catch (err) {
      if (err instanceof RepositoryAlreadyManifestedError) {
        throw new GenerationReportRejectedError('report_invalid', err.reason);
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
