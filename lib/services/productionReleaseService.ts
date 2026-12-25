import type { Prisma } from '@/generated/prisma/client';
import {
  OrchestratorApiError,
  ReleaseCommandUnsupportedError,
  type HostingDeployPort,
  type ReleaseEnvVar,
} from '@motir/orchestrator';
import type { HostedReleaseDto } from '@/lib/dto/hostedApplications';
import { resolveEnvironment } from '@/lib/environmentConfig/resolveEnvironment';
import {
  ApplicationNotFoundError,
  IllegalReleaseTransitionError,
  ProductionDatabaseUnreadableError,
  ReleaseDeployFailedError,
  ReleaseMigrationFailedError,
  type ReleaseStep,
} from '@/lib/hosting/errors';
import {
  idlePolicyColumns,
  idlePolicyOfRow,
  type HostedIdlePolicy,
} from '@/lib/hosting/idlePolicy';
import {
  directBuildMigrationEnv,
  runDirectBuildMigration,
} from '@/lib/hosting/directBuildMigration';
import type { HostingManifest } from '@/lib/hosting/manifest';
import { mergeProductionEnvironment } from '@/lib/hosting/releaseEnvironment';
import type { HostedReleaseCause } from '@/lib/hosting/vocabulary';
import { getHostingDeployPort } from '@/lib/orchestrator/hosting';
import { runServerlessReleaseCommand } from '@/lib/orchestrator/releaseCommand';
import { hostedApplicationRepository } from '@/lib/repositories/hostedApplicationRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import {
  hostedReleaseLeaseService,
  type ReleaseLeaseTimings,
} from '@/lib/services/hostedReleaseLeaseService';
import { hostedReleaseUsageService } from '@/lib/services/hostedReleaseUsageService';
import { productionUsageMeterService } from '@/lib/services/productionUsageMeterService';
import { hostedRepositoryAccessService } from '@/lib/services/hostedRepositoryAccessService';
import { productionDatabaseService } from '@/lib/services/productionDatabaseService';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';

// PUT ONE COMMIT INTO PRODUCTION (Story MOTIR-9797 · MOTIR-10030). The one entry
// point for a production release of a Motir repository: a merge (MOTIR-10031), a
// config change (MOTIR-10032), a promotion by ref (MOTIR-7144) and an idle-policy
// change (MOTIR-12107) all call `deployProductionRelease`, so there is no second
// path.
//
// ⚠️ THE ORDER DECIDES WHAT SERVES AFTER EACH FAILURE.
//   1. Under the application row's lock — and only for that — refuse a second
//      release while one is in flight, create the row and move it to
//      `releasing`. The lock is NOT held across the migration or the deploy.
//   2. The manifest of the exact commit, the production database (created on
//      the first release that needs one), and the environment.
//   3. The manifest's migration, as a one-off run of the release image, BEFORE
//      the deploy: a failed or timed-out migration fails the release and the
//      deploy is never called, so the previous release keeps serving. A directly
//      built project's runs through `runDirectBuildMigration` (MOTIR-13494), its
//      serverless target's port having no one-off command; every other project's
//      runs through its port.
//   4. The deploy. Only on success does the release go `live` and become the
//      application's current release, the old one `replaced`.
// While it runs, this process HOLDS the release (`hostedReleaseLeaseService`,
// MOTIR-13481): a release whose process stopped is settled to `failed` and the
// next one opens. Any error after the row opens settles it too.
// Every state move is `transitionRelease` (one conditional UPDATE) and every
// pointer move `swapCurrentRelease`.
//
// ⚠️ THE ENVIRONMENT CARRIES SECRETS. It lives in memory between its resolution
// and the port; it is never logged, stored or put in an error. A failure keeps
// only its step, HTTP status and code (`ReleaseDeployFailedError`), and that is
// all `failure_reason` records.

/** How long a migration may run before it is stopped and the release failed. */
export const PRODUCTION_MIGRATION_TIMEOUT_SECONDS = 15 * 60;

/** A code is passed on only when it looks like one, so a message cannot ride
 *  in its place. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ERROR_NAME = /^[A-Za-z]{1,64}$/;

export interface DeployProductionReleaseInput {
  projectRepositoryId: string;
  /** The commit released — the full sha. */
  commitSha: string;
  /** The tag or branch the release was asked for, when asked by ref. */
  ref?: string | null;
  /** What the release was (MOTIR-10103): the commit's subject, the pull
   *  request a merge came from, and who asked for a release of a ref. */
  commitSubject?: string | null;
  pullRequestNumber?: number | null;
  requestedById?: string | null;
  /** The image the caller built for that commit. */
  artifactRef: string;
  cause: HostedReleaseCause;
  /** The idle policy this release runs, and that the application STORES when
   *  it goes live (the idle-policy switch, MOTIR-12107). Absent, the release
   *  runs the stored one. A release that fails stores nothing. */
  idle?: HostedIdlePolicy;
}

export interface ProductionReleaseDeps {
  /** The hosting manifest at a commit; GitHub through the repository's
   *  credential by default. */
  readManifest?: (projectRepositoryId: string, commitSha: string) => Promise<HostingManifest>;
  /** How long the release is held and how often that is renewed. */
  lease?: ReleaseLeaseTimings;
}

/** The step, status and code of any failure — nothing else of it. */
function failureOf(releaseId: string, step: ReleaseStep, error: unknown): ReleaseDeployFailedError {
  if (error instanceof ReleaseDeployFailedError) return error;
  const status = error instanceof OrchestratorApiError ? error.status : null;
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : '';
  const causeCode =
    typeof code === 'string' && ERROR_CODE.test(code)
      ? code
      : ERROR_NAME.test(name)
        ? name
        : 'UNKNOWN';
  return new ReleaseDeployFailedError(releaseId, step, status, causeCode);
}

async function inStep<T>(releaseId: string, step: ReleaseStep, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw failureOf(releaseId, step, error);
  }
}

/** The release's `failure_reason`: the step and what it ended with. */
function reasonOf(error: ReleaseDeployFailedError | ReleaseMigrationFailedError): string {
  if (error instanceof ReleaseMigrationFailedError) {
    return error.timedOut ? 'migrate: timed out' : `migrate: exit ${error.exitCode ?? 'unknown'}`;
  }
  return `${error.step}: ${error.causeCode}${error.status === null ? '' : ` (HTTP ${error.status})`}`;
}

/** The application's stored idle policy. */
async function storedIdlePolicy(applicationId: string): Promise<HostedIdlePolicy> {
  const row = await withSystemContext((tx) =>
    hostedApplicationRepository.findIdlePolicy(applicationId, tx),
  );
  if (!row) throw new ApplicationNotFoundError(applicationId);
  return idlePolicyOfRow(row);
}

/** Create the release and move it to `releasing`, under the application row's
 *  lock, refusing while another release of the application is in flight. */
async function openRelease(
  applicationId: string,
  input: DeployProductionReleaseInput,
  lease?: ReleaseLeaseTimings,
): Promise<HostedReleaseDto> {
  return withSystemContext(async (tx: Prisma.TransactionClient) => {
    if (!(await hostedApplicationRepository.lockForUpdate(applicationId, tx))) {
      throw new ApplicationNotFoundError(applicationId);
    }
    await hostedReleaseLeaseService.refuseInFlight(applicationId, tx);
    const created = await hostedApplicationService.createRelease(
      {
        applicationId,
        commitSha: input.commitSha,
        ref: input.ref ?? null,
        commitSubject: input.commitSubject ?? null,
        pullRequestNumber: input.pullRequestNumber ?? null,
        requestedById: input.requestedById ?? null,
        cause: input.cause,
      },
      tx,
    );
    const opened = await hostedApplicationService.transitionRelease(
      created.id,
      'building',
      'releasing',
      { artifactRef: input.artifactRef },
      tx,
    );
    await hostedReleaseLeaseService.takeLease(created.id, tx, lease);
    return opened;
  });
}

/** One release's migrate step, as both ways of running it need it. */
interface MigrateStep {
  readonly releaseId: string;
  readonly applicationId: string;
  readonly input: DeployProductionReleaseInput;
  readonly manifest: HostingManifest;
  /** The release's own environment, without the direct string. */
  readonly env: readonly ReleaseEnvVar[];
  /** Refuses once another process settled the release (MOTIR-13481). Asked right
   *  before the migration runs. */
  readonly assertHeld: () => Promise<void>;
}

/** A directly built project's migration, run by Motir (MOTIR-13494). */
async function migrateDirectBuild({
  releaseId,
  applicationId,
  input,
  manifest,
  env,
  assertHeld,
}: MigrateStep): Promise<void> {
  await assertHeld();
  const result = await inStep(releaseId, 'migrate', () =>
    runDirectBuildMigration(
      {
        applicationId,
        projectRepositoryId: input.projectRepositoryId,
        commitSha: input.commitSha,
        artifactRef: input.artifactRef,
        env,
        timeoutSeconds: PRODUCTION_MIGRATION_TIMEOUT_SECONDS,
        manifest,
      },
      {
        readManifest: hostedRepositoryAccessService.readManifestAt,
        readMigrationEnv: productionDatabaseService.getProductionMigrationEnv,
        runCommand: runServerlessReleaseCommand,
      },
    ),
  );
  switch (result.outcome) {
    case 'exited':
      throw new ReleaseMigrationFailedError(releaseId, result.exitCode, false);
    case 'timed_out':
      throw new ReleaseMigrationFailedError(releaseId, null, true);
    case 'unavailable':
      throw failureOf(releaseId, 'migrate', new ReleaseCommandUnsupportedError(result.target));
  }
}

/** Every other project's migration: a one-off run of the image on its own target. */
async function migrateThroughPort(
  { releaseId, applicationId, input, manifest, env, assertHeld }: MigrateStep,
  port: HostingDeployPort,
  appRef: string,
): Promise<void> {
  const command =
    manifest.database.kind === 'postgres' ? manifest.database.migrateCommand : undefined;
  if (!command) return;
  const migrationEnv = await inStep(releaseId, 'migrate', async () => {
    const { DIRECT_URL } = await productionDatabaseService.getProductionMigrationEnv(applicationId);
    return directBuildMigrationEnv(env, DIRECT_URL);
  });
  await assertHeld();
  const result = await inStep(releaseId, 'migrate', () =>
    port.runReleaseCommand({
      appRef,
      artifact: { kind: 'image', ref: input.artifactRef },
      command,
      env: migrationEnv,
      timeoutSeconds: PRODUCTION_MIGRATION_TIMEOUT_SECONDS,
    }),
  );
  if (result.timedOut || result.exitCode !== 0) {
    throw new ReleaseMigrationFailedError(releaseId, result.exitCode, result.timedOut);
  }
}

/**
 * Settle a release an unexpected error stopped, keeping only the error's code.
 * Never throws, so the caller's own error is the one reported: a release that
 * already left `releasing` has nothing to settle, and one this cannot write is
 * settled as interrupted once its lease lapses.
 */
async function settleUnexpected(releaseId: string, error: unknown): Promise<void> {
  try {
    await hostedApplicationService.transitionRelease(releaseId, 'releasing', 'failed', {
      failureReason: reasonOf(failureOf(releaseId, 'finish', error)),
    });
  } catch (settleError) {
    if (settleError instanceof IllegalReleaseTransitionError) return;
    console.error('[productionReleaseService] settling a failed release failed', {
      releaseId,
      error: settleError instanceof Error ? settleError.name : 'UNKNOWN',
    });
  }
}

/**
 * Settle a release one of its steps failed. One already settled as interrupted
 * stays as it is: the step's reason is logged and answered to the caller, who
 * would otherwise be told only that the release had moved.
 */
async function settleFailed(
  release: HostedReleaseDto,
  failureReason: string,
): Promise<HostedReleaseDto> {
  try {
    return await hostedApplicationService.transitionRelease(release.id, 'releasing', 'failed', {
      failureReason,
    });
  } catch (settleError) {
    if (!(settleError instanceof IllegalReleaseTransitionError)) throw settleError;
    console.warn('[productionReleaseService] a release settled as interrupted then failed', {
      releaseId: release.id,
      failureReason,
    });
    return { ...release, state: 'failed', failureReason };
  }
}

async function deployProductionRelease(
  input: DeployProductionReleaseInput,
  deps: ProductionReleaseDeps = {},
): Promise<HostedReleaseDto> {
  const readManifest = deps.readManifest ?? hostedRepositoryAccessService.readManifestAt;
  const app = await hostedApplicationService.ensureApplication(input.projectRepositoryId);
  const release = await openRelease(app.id, input, deps.lease);
  const id = release.id;
  const held = hostedReleaseLeaseService.holdRelease(
    { id, workspaceId: app.workspaceId },
    deps.lease,
  );

  try {
    const manifest = await inStep(id, 'manifest', () =>
      readManifest(input.projectRepositoryId, input.commitSha),
    );
    const needsDatabase = manifest.database.kind === 'postgres';
    const database = needsDatabase
      ? await inStep(id, 'database', async () => {
          await productionDatabaseService.ensureProductionDatabase(app.id);
          return productionDatabaseService.getProductionDatabaseEnv(app.id);
        })
      : null;
    const env = await inStep(id, 'environment', async () =>
      mergeProductionEnvironment(
        await resolveEnvironment(input.projectRepositoryId, 'production', {
          workspaceId: app.workspaceId,
        }),
        database,
      ),
    );
    // The project's kind, which decides who runs the migration (MOTIR-13494), and
    // the row's recorded hosting decision: its size, and on `aws` its SHAPE
    // (MOTIR-12093, MOTIR-5769 §4). The shape is passed exactly as recorded and
    // never inferred — an `aws` row with none is refused by the port by name
    // (`deploy: HOSTING_SHAPE_REQUIRED`), and every other target ignores it.
    const { size, shape, projectKind } = await inStep(id, 'environment', async () => {
      const facts = await withSystemContext((tx) =>
        projectRepoRepository.findDeployFactsInTx(input.projectRepositoryId, tx),
      );
      return {
        size: facts?.hostingSize ?? 'small',
        shape: facts?.hostingShape ?? null,
        projectKind: facts?.projectKind ?? 'regular',
      };
    });

    const port: HostingDeployPort = getHostingDeployPort(app.target);
    const { appRef } = await inStep(id, 'app', () =>
      port.ensureApp({
        repositoryId: input.projectRepositoryId,
        environment: { kind: 'production' },
      }),
    );
    // Recorded as soon as the app exists: the address forwards to it by this name
    // and a teardown destroys it by this name. Only the Fly enablement recorded it
    // before, so an app deployed on another target had an address with no upstream.
    await inStep(id, 'app', () =>
      withWorkspaceServiceContext(app.workspaceId, (tx) =>
        hostedApplicationRepository.setProductionAppName(app.id, appRef, tx),
      ),
    );
    const artifact = { kind: 'image', ref: input.artifactRef } as const;

    const migration: MigrateStep = {
      releaseId: id,
      applicationId: app.id,
      input,
      manifest,
      env,
      assertHeld: held.assertHeld,
    };
    if (projectKind === 'build_directly') await migrateDirectBuild(migration);
    else await migrateThroughPort(migration, port, appRef);

    // Close the serving release's usage window while it still serves: once the
    // deploy replaces it the port need not answer for its handle (MOTIR-10034).
    // Never fails the release — a settle that cannot read records nothing.
    const serving = (
      await hostedApplicationService.getApplicationForRepositorySystem(input.projectRepositoryId)
    )?.currentRelease;
    if (serving?.state === 'live') {
      await hostedReleaseUsageService.settleReleaseUsage(serving.id);
      // Its last window charged too (MOTIR-12108); never throws.
      await productionUsageMeterService.accrueOutgoingRelease(serving.id);
    }

    // The idle policy (MOTIR-12107): the one asked for, or the application's
    // stored one, read now — releases of one application are serialised, so no
    // other change of it can land between this read and the go-live.
    await held.assertHeld();
    const handle = await inStep(id, 'deploy', async () => {
      const idle = input.idle ?? (await storedIdlePolicy(app.id));
      return port.deploy({
        appRef,
        environment: { kind: 'production' },
        artifact,
        runtime: manifest,
        env,
        size,
        idle,
        ...(shape ? { shape } : {}),
      });
    });

    return await withSystemContext(async (tx) => {
      const live = await hostedApplicationService.transitionRelease(
        id,
        'releasing',
        'live',
        { providerReleaseId: handle.releaseId, providerRef: handle.providerRef },
        tx,
      );
      await hostedApplicationService.swapCurrentRelease(app.id, id, tx);
      // Stored only once the port has accepted it and the release is live, in
      // the same transaction as the swap.
      if (input.idle) {
        await hostedApplicationRepository.setIdlePolicy(app.id, idlePolicyColumns(input.idle), tx);
      }
      return live;
    });
  } catch (error) {
    if (
      !(error instanceof ReleaseDeployFailedError || error instanceof ReleaseMigrationFailedError)
    ) {
      await settleUnexpected(id, error);
      throw error;
    }
    return await settleFailed(release, reasonOf(error));
  } finally {
    await held.stop();
  }
}

/** A release whose BUILD failed: its row, created straight into `failed` with
 *  the reason, the application's pointers untouched. */
async function recordFailedRelease(
  projectRepositoryId: string,
  commitSha: string,
  reason: string,
  options: Pick<
    DeployProductionReleaseInput,
    'ref' | 'commitSubject' | 'pullRequestNumber' | 'requestedById'
  > & { cause?: HostedReleaseCause } = {},
): Promise<HostedReleaseDto> {
  const app = await hostedApplicationService.ensureApplication(projectRepositoryId);
  return withSystemContext(async (tx) => {
    const created = await hostedApplicationService.createRelease(
      {
        applicationId: app.id,
        commitSha,
        ref: options.ref ?? null,
        commitSubject: options.commitSubject ?? null,
        pullRequestNumber: options.pullRequestNumber ?? null,
        requestedById: options.requestedById ?? null,
        cause: options.cause ?? 'merge',
      },
      tx,
    );
    return hostedApplicationService.transitionRelease(
      created.id,
      'building',
      'failed',
      { failureReason: reason },
      tx,
    );
  });
}

/**
 * The SECRET entries a production release of the application runs with, read
 * fresh (MOTIR-12105): every production entry saved as a secret, and the
 * production database's connection string as the reserved `DATABASE_URL` when
 * the application has one — the same merge `deployProductionRelease` hands the
 * port, so a reader masking a release's output masks exactly what it was given.
 *
 * It lives here because this service is the one door to the production
 * database's value (MOTIR-10028); the logs service asks for the secrets, never
 * for the database. An application with no database adds nothing; a stored
 * value that will not decrypt is thrown, so a caller fails closed rather than
 * showing output it could not mask. The values live in memory only.
 */
async function productionSecretEnvironment(application: {
  id: string;
  workspaceId: string;
  projectRepositoryId: string;
}): Promise<ReleaseEnvVar[]> {
  const resolved = await resolveEnvironment(application.projectRepositoryId, 'production', {
    workspaceId: application.workspaceId,
  });
  let database: { readonly DATABASE_URL: string } | null;
  try {
    database = await productionDatabaseService.getProductionDatabaseEnv(application.id);
  } catch (error) {
    if (!(error instanceof ProductionDatabaseUnreadableError) || error.reason !== 'absent') {
      throw error;
    }
    database = null;
  }
  return mergeProductionEnvironment(resolved, database).filter((entry) => entry.secret);
}

export const productionReleaseService = {
  deployProductionRelease,
  recordFailedRelease,
  productionSecretEnvironment,
};
