import { createHmac } from 'node:crypto';
import type { PreviewDeployment, PreviewDeploymentState } from '@/generated/prisma/client';
import type {
  ReleaseEnvVar,
  ReleaseHandle,
  ReleaseRuntime,
  ReleaseUsage,
} from '@motir/orchestrator';
import { networkWasMissing } from '@/lib/ciFleet/hostingTenantAccounts';
import { actionsRunsClient, ActionsRunsError } from '@/lib/github/actionsRuns';
import { mintInstallationToken } from '@/lib/github/appAuth';
import {
  previewDeploymentsClient,
  type PreviewDeploymentStatusState,
} from '@/lib/github/previewDeployments';
import type { RepositoryCoordinates } from '@/lib/github/repositoryActionsConfig';
import { seedPromotionGithub } from '@/lib/github/seedPromotion';
import { HOSTED_IDLE_SECONDS_DEFAULT } from '@/lib/hosting/idlePolicy';
import { parseHostingManifest, type HostingManifest } from '@/lib/hosting/manifest';
import {
  dispatchEventInTransaction,
  prepareEventInTransaction,
  sendEvent,
} from '@/lib/jobs/sendEvent';
// From the composition root, not `./hosting`: loading it binds the preview
// meter to the ports' destroys (MOTIR-5777), which this service never calls.
import { getHostingDeployPort, hostingOriginSecretKey } from '@/lib/orchestrator';
import { previewDomain } from '@/lib/preview/config';
import { NEON_PREVIEW_TARGETS } from '@/lib/preview/enablement';
import { choosePreviewHostName } from '@/lib/preview/hostName';
import {
  parsePreviewImageRunEvent,
  parsePreviewPullRequestEvent,
  type PreviewDeliveryRepository,
} from '@/lib/preview/lifecycleEvents';
import {
  createPreviewBranch,
  deletePreviewBranch,
  deletePreviewDatabase,
  ensurePreviewDatabase,
  previewBranchName,
  previewDatabaseApplicationRef,
} from '@/lib/preview/previewDatabase';
import { LIVE_PREVIEW_STATES } from '@/lib/preview/states';
import { githubInstallationRepository } from '@/lib/repositories/githubInstallationRepository';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { hostingTenantAccountRepository } from '@/lib/repositories/hostingTenantAccountRepository';
import { previewDeploymentRepository } from '@/lib/repositories/previewDeploymentRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import {
  bindWorkspaceContext,
  withSystemContext,
  withWorkspaceServiceContext,
} from '@/lib/workspaces/context';

// THE PREVIEW LIFECYCLE (Story MOTIR-5766 · MOTIR-5776, decision MOTIR-5769 §4,
// §6 and §9). The events Motir already receives, wired to a pull request's
// preview:
//
//   pull_request opened / synchronize / reopened → the row `building` for the new
//       head; a GitHub deployment on that head, `in_progress`
//   preview-image run succeeded  → `starting`; the preview's app, its Neon branch,
//       the release; `ready` + `success` with `environment_url` once healthy
//   preview-image run did not    → `failed` + `failure`, with a reason — but a
//       run that found an AWS account's idle network gone leaves it `building`,
//       and is run again, once per head, when the network is back (MOTIR-13742)
//   pull_request closed          → `closed`; the app and branch destroyed,
//       `inactive`
//   takeover                     → every preview closed as above, then the
//       repository's preview image app and Neon preview project destroyed
//   the reaper                   → finishes what a crash interrupted, closes a
//       preview whose close was missed
//
// Only for a repository whose previews `previewEnablementService` switched on;
// every other delivery is `not_enabled` and touches nothing.
//
// ⚠️ COMMIT, THEN EFFECT. A webhook commits the transition and enqueues the
// effect; the effect re-reads the row and acts only while it is still in the
// state that ordered it. Every outbound call (GitHub, the deploy port, the
// database port) runs outside any transaction, after the state that orders it
// has committed. A crash between the two leaves a row the reaper can finish:
// teardown clears each resource name as it destroys it, so a `closed` row that
// still names one is exactly an unfinished teardown.
//
// ⚠️ A SETTLED PREVIEW'S STATUS IS AN EFFECT OF ITS OWN (MOTIR-13776). The step
// that settles a row cannot also post its `success` or `failure`: once the row has
// moved, the step's retry finds nothing to settle and never posts. So the move
// queues the post in its own transaction (`commitSettled`), and the post's retry
// re-reads the row and posts again. Nothing re-posts a settled row otherwise.
//
// ⚠️ A SAVED DEPLOYMENT IS NOT A POSTED `in_progress` (MOTIR-13778). The post comes
// after the deployment is saved and may fail alone, so the row also names the
// deployment that was told (`announcedDeploymentId`), and an announce posts until
// the two agree. A new deployment differs from the one told, so nothing clears it.
//
// ⚠️ OUT OF ORDER IS NORMAL. A preview-image run for any SHA but the row's head
// is stale and ignored; a `closed` row ignores everything but a reopen.
//
// SCOPE EDGE. Charging what `destroyApp` returns is the metering card's (it binds
// a sink at composition; this returns the usage and calls no billing code); the
// push credential is enablement's; serving the host is serving's.

/** How long a start waits for the release's health check: polls × interval, ten
 *  minutes — an image pull, the preview branch's migrations and a cold boot. */
export const PREVIEW_START_POLLS = 20;
export const PREVIEW_START_POLL_MS = 30_000;

/** A live row untouched this long is re-checked against GitHub by the reaper —
 *  and one still `starting` has outlived its start job (ten minutes) six times. */
export const PREVIEW_REAP_RECHECK_MS = 60 * 60_000;

/** What a preview Machine is told about idling (recorded on Fly, native on
 *  serverless; AWS previews run until closed, §4) — the same window a new
 *  production application suspends after (MOTIR-12107). */
const PREVIEW_IDLE_SECONDS = HOSTED_IDLE_SECONDS_DEFAULT;

export type PreviewLifecycleOutcome =
  /** A delivery the lifecycle does not act on. */
  | 'ignored'
  /** The repository is unknown, not Motir's, or its previews are not on. */
  | 'not_enabled'
  /** A run for a head that is not the row's, or an event after `closed`. */
  | 'stale'
  | 'building'
  | 'starting'
  | 'failed'
  | 'closed';

export interface PreviewLifecycleResult {
  readonly outcome: PreviewLifecycleOutcome;
  readonly previewId?: string;
}

/** The effects a committed transition enqueues. */
export type PreviewEffect = 'announce' | 'report_ready' | 'report_failure' | 'teardown';

export interface PreviewEffectRequestedData {
  workspaceId: string;
  previewId: string;
  effect: PreviewEffect;
  idempotencyKey: string;
}

export interface PreviewStartRequestedData {
  workspaceId: string;
  previewId: string;
  headSha: string;
  idempotencyKey: string;
}

export type PreviewStartResult =
  | { readonly status: 'deployed'; readonly handle: ReleaseHandle }
  | { readonly status: 'skipped' }
  | { readonly status: 'failed'; readonly reason: string };

export type PreviewHealth = 'healthy' | 'unhealthy' | 'pending';

export interface PreviewTeardownResult {
  readonly status: 'torn_down' | 'skipped' | 'unresolvable';
  /** What the app's releases ran — for metering. */
  readonly usage: readonly ReleaseUsage[];
}

export interface PreviewReapResult {
  readonly teardownsFinished: number;
  readonly closed: number;
  readonly announced: number;
  readonly startsAbandoned: number;
  readonly failed: number;
}

export interface PreviewRepositoryTeardownResult {
  readonly closed: number;
  readonly usage: readonly ReleaseUsage[];
}

// ── Reading what a row is about ─────────────────────────────────────────────

type FoundSubject = NonNullable<
  Awaited<ReturnType<typeof projectRepoRepository.findPreviewLifecycleSubjectInTx>>
>;

/** A row read THROUGH its mirror, so its repository is always realized. */
type Subject = FoundSubject & { githubRepo: NonNullable<FoundSubject['githubRepo']> };

/** A subject whose previews are on: realized, hosted, not leaving. */
type EnabledSubject = Subject & { hostingTarget: NonNullable<Subject['hostingTarget']> };

function isEnabled(subject: Subject | null): subject is EnabledSubject {
  return (
    subject !== null &&
    subject.previewEnabledAt !== null &&
    subject.takeoverState === null &&
    subject.state === 'created' &&
    subject.hostingTarget !== null
  );
}

/** The row behind a mirror, read in `tx` — realized by construction. */
async function subjectOfMirror(
  githubRepoId: string,
  tx: Parameters<Parameters<typeof withSystemContext>[0]>[0],
): Promise<Subject | null> {
  return (await projectRepoRepository.findPreviewLifecycleSubjectByGithubRepoInTx(
    githubRepoId,
    tx,
  )) as Subject | null;
}

/** Installation + repository id → the row, inside the delivery's system context. */
async function subjectForDelivery(
  delivery: PreviewDeliveryRepository,
  tx: Parameters<Parameters<typeof withSystemContext>[0]>[0],
): Promise<Subject | null> {
  const installation = await githubInstallationRepository.findByInstallationId(
    delivery.installationId,
    tx,
  );
  if (!installation) return null;
  const repo = await githubRepoRepository.findByInstallationAndRepoId(
    installation.id,
    delivery.providerRepoId,
    tx,
  );
  return repo ? subjectOfMirror(repo.id, tx) : null;
}

/** The tenant account a subject's organisation deploys into on AWS, if any. */
async function tenantAccountOf(
  subject: Subject,
  tx: Parameters<Parameters<typeof withSystemContext>[0]>[0],
) {
  if (subject.hostingTarget !== 'aws') return null;
  return hostingTenantAccountRepository.findByOrganizationId(subject.workspace.organizationId, tx);
}

/** Why a head has no image: what its run ended with (`lib/preview/failureReason.ts`
 *  recognises it). */
function imageFailureReason(conclusion: string): string {
  return (
    `The preview image did not build: the "Preview image" workflow ended ` +
    `with "${conclusion}". Its run log on GitHub says why.`
  );
}

/** A row and the repository it belongs to, read together. */
async function readPreview(
  previewId: string,
): Promise<{ row: PreviewDeployment; subject: Subject | null } | null> {
  return withSystemContext(async (tx) => {
    const row = await previewDeploymentRepository.findById(previewId, tx);
    if (!row) return null;
    return { row, subject: await subjectOfMirror(row.repoId, tx) };
  });
}

function coordinatesOf(subject: Subject): RepositoryCoordinates {
  return {
    installationId: subject.githubRepo.installation.installationId,
    owner: subject.githubRepo.owner,
    repo: subject.githubRepo.name,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function enqueue(data: PreviewEffectRequestedData): Promise<void> {
  await sendEvent('preview/effect.requested', data);
}

/** The row a write is made ON: its id and the workspace its own row carries.
 *  `preview_deployment`'s policy reads `app.system_admin` on USING only, so
 *  every write binds that workspace (MOTIR-10219). */
type PreviewRowRef = Pick<PreviewDeployment, 'id' | 'workspaceId'>;

/** Commit a transition in its own short transaction, bound to the row's workspace. */
async function commitTransition(
  row: PreviewRowRef,
  from: readonly PreviewDeploymentState[],
  to: PreviewDeploymentState,
  patch: Parameters<typeof previewDeploymentRepository.transition>[3] = {},
): Promise<PreviewDeployment | null> {
  return withWorkspaceServiceContext(row.workspaceId, (tx) =>
    previewDeploymentRepository.transition(row.id, from, to, patch, tx),
  );
}

/** The effect that posts a settled row's status. */
function settledEffect(row: PreviewDeployment): PreviewEffectRequestedData {
  const [effect, name] =
    row.state === 'ready'
      ? (['report_ready', 'ready'] as const)
      : (['report_failure', 'failure'] as const);
  return {
    workspaceId: row.workspaceId,
    previewId: row.id,
    effect,
    // The move's own time: a head that settles again, reopened or started again,
    // is reported again.
    idempotencyKey: `preview:${row.id}:${name}:${row.headSha}:${row.updatedAt.toISOString()}`,
  };
}

/** Settle a row and queue its GitHub status in ONE transaction, so a settled row
 *  always has the run that reports it. Null, with nothing queued, for a row that
 *  has moved on. */
async function commitSettled(
  row: PreviewRowRef,
  from: readonly PreviewDeploymentState[],
  to: 'ready' | 'failed',
  patch: Parameters<typeof previewDeploymentRepository.transition>[3] = {},
): Promise<PreviewDeployment | null> {
  const prepared = await prepareEventInTransaction('preview/effect.requested');
  return withWorkspaceServiceContext(row.workspaceId, async (tx) => {
    const settled = await previewDeploymentRepository.transition(row.id, from, to, patch, tx);
    if (settled) await dispatchEventInTransaction(tx, prepared, settledEffect(settled));
    return settled;
  });
}

async function record(
  row: PreviewRowRef,
  states: readonly PreviewDeploymentState[],
  patch: Parameters<typeof previewDeploymentRepository.recordWhileIn>[2],
): Promise<PreviewDeployment | null> {
  return withWorkspaceServiceContext(row.workspaceId, (tx) =>
    previewDeploymentRepository.recordWhileIn(row.id, states, patch, tx),
  );
}

function createDeployment(row: PreviewDeployment, subject: Subject): Promise<string> {
  return previewDeploymentsClient.createDeployment(coordinatesOf(subject), {
    sha: row.headSha,
    pullRequestNumber: row.pullRequestNumber,
  });
}

/** Whether a building row's GitHub deployment has yet to be told `in_progress`. */
function awaitsAnnounce(row: PreviewDeployment): boolean {
  return (
    row.state === 'building' &&
    (!row.githubDeploymentId || row.announcedDeploymentId !== row.githubDeploymentId)
  );
}

/**
 * Tell GitHub the row's head is building, on the deployment it already has or on a
 * new one. False, with nothing posted, when the row stopped building, or moved to
 * another head, while its deployment was being made.
 */
async function announceBuilding(row: PreviewDeployment, subject: Subject): Promise<boolean> {
  let githubDeploymentId = row.githubDeploymentId;
  if (!githubDeploymentId) {
    const made = await createDeployment(row, subject);
    const attached = await withWorkspaceServiceContext(row.workspaceId, (tx) =>
      previewDeploymentRepository.attachDeployment(
        row.id,
        { headSha: row.headSha, githubDeploymentId: made },
        tx,
      ),
    );
    if (attached?.state !== 'building') return false;
    githubDeploymentId = made;
  }
  await previewDeploymentsClient.postStatus(coordinatesOf(subject), githubDeploymentId, {
    state: 'in_progress',
    description: 'Building the preview image',
  });
  await record(row, ['building'], { announcedDeploymentId: githubDeploymentId });
  return true;
}

/**
 * Post a settled row's status on its deployment, creating the deployment first when the
 * announce never ran (a crash, a GitHub outage) — so a `failure` or `success` is
 * never lost for want of the deployment it belongs to. Recorded only while the
 * row is still in `states`, so a deployment made for a head the row has since
 * left is not attached to the new one.
 */
async function postStatus(
  row: PreviewDeployment,
  subject: Subject,
  states: readonly PreviewDeploymentState[],
  status: { state: PreviewDeploymentStatusState; environmentUrl?: string; description: string },
): Promise<void> {
  let deploymentId = row.githubDeploymentId;
  if (!deploymentId) {
    deploymentId = await createDeployment(row, subject);
    await record(row, states, { githubDeploymentId: deploymentId });
  }
  await previewDeploymentsClient.postStatus(coordinatesOf(subject), deploymentId, status);
}

// ── What a release runs ─────────────────────────────────────────────────────

/** The repository's manifest at the preview's head, read through the
 *  provisioning App. A missing or invalid manifest throws its named error. */
async function manifestAt(
  coordinates: RepositoryCoordinates,
  sha: string,
): Promise<HostingManifest> {
  const { token } = await mintInstallationToken(coordinates.installationId, 'provisioning');
  const text = await seedPromotionGithub.readHostingManifest(
    { owner: coordinates.owner, repo: coordinates.repo, token },
    sha,
  );
  return parseHostingManifest(text);
}

/** Single-quote `value` for a POSIX shell. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The manifest as the port reads it. A postgres preview runs its migrations on
 * its OWN branch before it serves (§6: "each preview branch then runs
 * `migrateCommand` itself, so the PR's own migrations apply"), so the start
 * command is the migration, then the server; `migrate deploy` is idempotent, so
 * a restarted Machine re-runs it harmlessly.
 */
export function previewRuntime(manifest: HostingManifest): ReleaseRuntime {
  const migrate =
    manifest.database.kind === 'postgres' ? manifest.database.migrateCommand : undefined;
  return {
    port: manifest.port,
    healthCheck: { path: manifest.healthCheck.path },
    startCommand: migrate
      ? `sh -c ${shellQuote(`${migrate} && exec ${manifest.startCommand}`)}`
      : manifest.startCommand,
    database: { kind: manifest.database.kind },
    requires: {
      websockets: manifest.requires.websockets,
      backgroundWork: manifest.requires.backgroundWork,
    },
  };
}

/**
 * The preview's environment (§9): its branch's connection pairs, under both the
 * port's names and the ADR's `DATABASE_URL_UNPOOLED`; a per-preview auth secret;
 * its own URL; console email; and no Google credentials. The auth secret is
 * DERIVED from the hosting key and the row id — unique per preview, stable across
 * its redeploys so a push does not sign every reviewer out, and never stored.
 */
export function previewEnvironment(input: {
  previewId: string;
  host: string;
  databaseEnv: readonly ReleaseEnvVar[];
  secretKey: string;
}): ReleaseEnvVar[] {
  const direct = input.databaseEnv.find((v) => v.name === 'DIRECT_URL');
  const authSecret = createHmac('sha256', input.secretKey)
    .update(`preview-auth:${input.previewId}`)
    .digest('hex');
  return [
    ...input.databaseEnv,
    ...(direct ? [{ name: 'DATABASE_URL_UNPOOLED', value: direct.value, secret: true }] : []),
    { name: 'BETTER_AUTH_SECRET', value: authSecret, secret: true },
    { name: 'BETTER_AUTH_URL', value: `https://${input.host}`, secret: false },
    { name: 'EMAIL_PROVIDER', value: 'console', secret: false },
    { name: 'NODE_ENV', value: 'production', secret: false },
  ];
}

// ── The service ─────────────────────────────────────────────────────────────

export const previewLifecycleService = {
  /** A `pull_request` delivery: a new head rebuilds, a close tears down. */
  async onPullRequest(body: Record<string, unknown>): Promise<PreviewLifecycleResult> {
    const event = parsePreviewPullRequestEvent(body);
    if (!event) return { outcome: 'ignored' };

    const committed = await withSystemContext(async (tx) => {
      const subject = await subjectForDelivery(event, tx);
      if (!isEnabled(subject)) return { outcome: 'not_enabled' as const };
      const existing = await previewDeploymentRepository.findForPullRequest(
        subject.githubRepo.id,
        event.pullRequestNumber,
        tx,
      );

      if (event.kind === 'closed') {
        if (!existing) return { outcome: 'ignored' as const };
        // Every write below binds the workspace of the row it writes, read above
        // (MOTIR-10219): `preview_deployment` admits no system-only write.
        await bindWorkspaceContext(tx, existing.workspaceId);
        const closed = await previewDeploymentRepository.transition(
          existing.id,
          LIVE_PREVIEW_STATES,
          'closed',
          {},
          tx,
        );
        return closed
          ? { outcome: 'closed' as const, row: closed }
          : { outcome: 'stale' as const, row: existing };
      }

      if (existing) {
        // A redelivery of the head the row already builds changes nothing.
        if (existing.headSha === event.headSha && existing.state !== 'closed') {
          return { outcome: 'stale' as const, row: existing };
        }
        await bindWorkspaceContext(tx, existing.workspaceId);
        const moved = await previewDeploymentRepository.transition(
          existing.id,
          ['building', 'starting', 'ready', 'failed', 'closed'],
          'building',
          {
            headSha: event.headSha,
            failureReason: null,
            githubDeploymentId: null,
            imageRerunRunId: null,
          },
          tx,
        );
        return { outcome: 'building' as const, row: moved ?? existing };
      }

      const host = await choosePreviewHostName(
        {
          pullRequestNumber: event.pullRequestNumber,
          repositoryName: subject.githubRepo.name,
          repositoryId: subject.id,
          domain: previewDomain(),
        },
        async (candidate) => (await previewDeploymentRepository.findByHost(candidate, tx)) !== null,
      );
      await bindWorkspaceContext(tx, subject.workspaceId);
      const created = await previewDeploymentRepository.upsertForPullRequest(
        {
          workspaceId: subject.workspaceId,
          repoId: subject.githubRepo.id,
          pullRequestNumber: event.pullRequestNumber,
          headSha: event.headSha,
          host,
        },
        tx,
      );
      return { outcome: 'building' as const, row: created };
    });

    const row = 'row' in committed ? committed.row : undefined;
    if (!row) return { outcome: committed.outcome };
    if (committed.outcome === 'building') {
      await enqueue({
        workspaceId: row.workspaceId,
        previewId: row.id,
        effect: 'announce',
        // The move's own time: a pull request reopened at the same head is
        // announced again, and an idle account's network comes back with it.
        idempotencyKey: `preview:${row.id}:announce:${row.headSha}:${row.updatedAt.toISOString()}`,
      });
    } else if (committed.outcome === 'closed') {
      await enqueue({
        workspaceId: row.workspaceId,
        previewId: row.id,
        effect: 'teardown',
        idempotencyKey: `preview:${row.id}:teardown:${row.updatedAt.toISOString()}`,
      });
    }
    return { outcome: committed.outcome, previewId: row.id };
  },

  /** A completed preview-image run: start the head's release, or record why not. */
  async onImageRun(body: Record<string, unknown>): Promise<PreviewLifecycleResult> {
    const event = parsePreviewImageRunEvent(body);
    if (!event) return { outcome: 'ignored' };

    // Resolved with no transaction open: the first use in a process is slow.
    const report = await prepareEventInTransaction('preview/effect.requested');
    const committed = await withSystemContext(async (tx) => {
      const subject = await subjectForDelivery(event, tx);
      if (!isEnabled(subject)) return { outcome: 'not_enabled' as const };
      const row = await previewDeploymentRepository.findForPullRequest(
        subject.githubRepo.id,
        event.pullRequestNumber,
        tx,
      );
      // A `failed` row takes a SUCCESS for its head: the workflow was run again
      // and the image is there now — what an AWS preview whose first push came
      // before the account's network was back needs (MOTIR-13738).
      // So does one that failed because the account had no network, removed or
      // never built, and is to be run again once it stands (MOTIR-13742,
      // MOTIR-13775): the head's first such run only.
      if (!row || row.headSha !== event.headSha) return { outcome: 'stale' as const };
      const rerunRunId =
        event.rawConclusion === 'failure' &&
        row.imageRerunSha !== row.headSha &&
        networkWasMissing(await tenantAccountOf(subject, tx), event.startedAt)
          ? event.runId
          : null;
      const awaited: readonly PreviewDeploymentState[] =
        event.conclusion === 'success' || rerunRunId ? ['building', 'failed'] : ['building'];
      if (!awaited.includes(row.state)) return { outcome: 'stale' as const };
      // The row's own workspace, read above (MOTIR-10219).
      await bindWorkspaceContext(tx, row.workspaceId);
      if (event.conclusion === 'success') {
        const moved = await previewDeploymentRepository.transition(
          row.id,
          awaited,
          'starting',
          { failureReason: null, imageRerunRunId: null },
          tx,
        );
        return moved ? { outcome: 'starting' as const, row: moved } : { outcome: 'stale' as const };
      }
      if (rerunRunId) {
        const waiting = await previewDeploymentRepository.transition(
          row.id,
          awaited,
          'building',
          {
            imageRerunRunId: rerunRunId,
            failureReason: null,
            // A deployment already told `failure` is replaced by one in progress.
            ...(row.state === 'failed' ? { githubDeploymentId: null } : {}),
          },
          tx,
        );
        return waiting
          ? { outcome: 'building' as const, row: waiting }
          : { outcome: 'stale' as const };
      }
      const failed = await previewDeploymentRepository.transition(
        row.id,
        ['building'],
        'failed',
        { failureReason: imageFailureReason(event.rawConclusion), imageRerunRunId: null },
        tx,
      );
      if (!failed) return { outcome: 'stale' as const };
      // With the move, as in `commitSettled`: a queue that refuses it undoes both,
      // and the run delivered again settles the row (MOTIR-13779).
      await dispatchEventInTransaction(tx, report, settledEffect(failed));
      return { outcome: 'failed' as const, row: failed };
    });

    const row = 'row' in committed ? committed.row : undefined;
    if (!row) return { outcome: committed.outcome };
    if (committed.outcome === 'building') {
      await enqueue({
        workspaceId: row.workspaceId,
        previewId: row.id,
        // Brings the network back, then runs the workflow again.
        effect: 'announce',
        idempotencyKey: `preview:${row.id}:announce:${row.headSha}:${row.updatedAt.toISOString()}`,
      });
    } else if (committed.outcome === 'starting') {
      await sendEvent('preview/start.requested', {
        workspaceId: row.workspaceId,
        previewId: row.id,
        headSha: row.headSha,
        // The move's own time: a head started again after a failed start must not
        // be taken for the start it already had.
        idempotencyKey: `preview:${row.id}:start:${row.headSha}:${row.updatedAt.toISOString()}`,
      });
    }
    return { outcome: committed.outcome, previewId: row.id };
  },

  /** Run one enqueued effect against the row as it is NOW. */
  async runEffect(previewId: string, effect: PreviewEffect): Promise<{ status: string }> {
    if (effect === 'teardown') return this.teardown(previewId);
    const read = await readPreview(previewId);
    if (!read?.subject) return { status: 'skipped' };
    const { row, subject } = read;
    if (effect === 'announce') {
      // `failed` too: the push that needed the network below may have failed
      // before this ran, and running that workflow again needs it still.
      if (row.state !== 'building' && row.state !== 'failed') return { status: 'skipped' };
      try {
        const announced = awaitsAnnounce(row) && (await announceBuilding(row, subject));
        return { status: announced ? 'announced' : 'skipped' };
      } finally {
        // A status GitHub keeps refusing must not hold back the push.
        await this.restorePushNetwork(row, subject);
      }
    }
    if (effect === 'report_ready') {
      if (row.state !== 'ready') return { status: 'skipped' };
      await postStatus(row, subject, ['ready'], {
        state: 'success',
        environmentUrl: `https://${row.host}`,
        description: 'The preview is ready',
      });
      return { status: 'reported' };
    }
    if (row.state !== 'failed') return { status: 'skipped' };
    await postStatus(row, subject, ['failed'], {
      state: 'failure',
      description: row.failureReason ?? 'The preview could not start.',
    });
    return { status: 'reported' };
  },

  /**
   * The workflow is about to push this head's image as a role that trusts the
   * GitHub OIDC provider in the account's network stack, which an idle AWS account
   * has given up (MOTIR-13738) and a new one never had (MOTIR-13775). Nothing else
   * asks for the network until an image has been pushed, so an announce brings it
   * up, and so does each retry of it.
   */
  async restorePushNetwork(row: PreviewDeployment, subject: Subject): Promise<void> {
    if (!isEnabled(subject) || subject.hostingTarget !== 'aws') return;
    await getHostingDeployPort('aws').ensurePushNamespace({
      repositoryId: subject.id,
      kind: 'preview',
    });
    await this.rerunImage(row.id);
  },

  /**
   * The network is back: run again the head's image run that failed for want of
   * it (MOTIR-13742). GitHub's own state decides, by the time the run's latest
   * attempt started: one that started after the network came back is a re-run
   * already, a person's or this one's before a crash, so a repeat of this never
   * runs the workflow twice. A run still going is left to its own delivery, which
   * asks again if it too found no network.
   */
  async rerunImage(previewId: string): Promise<void> {
    const read = await withSystemContext(async (tx) => {
      const row = await previewDeploymentRepository.findById(previewId, tx);
      if (row?.state !== 'building' || !row.imageRerunRunId) return null;
      const subject = await subjectOfMirror(row.repoId, tx);
      if (!isEnabled(subject)) return null;
      return { row, subject, account: await tenantAccountOf(subject, tx) };
    });
    if (!read) return;
    const { row, subject, account } = read;
    const runId = row.imageRerunRunId!;
    const coordinates = coordinatesOf(subject);
    const run = await actionsRunsClient.readRunState(coordinates, runId);
    if (run && networkWasMissing(account, run.startedAt)) {
      if (!run.completed || run.conclusion !== 'failure') return;
      const answer = await actionsRunsClient.rerunFailedJobs(coordinates, runId);
      if (answer !== true) {
        // Someone ran it again since the read: the effect's retry reads it anew.
        if (answer.mayClear) throw new ActionsRunsError(answer.status, 'the re-run may clear');
        return this.failImage(row);
      }
    } else if (!run) {
      return this.failImage(row);
    }
    await withWorkspaceServiceContext(row.workspaceId, (tx) =>
      previewDeploymentRepository.finishImageRerun(row.id, { runId, headSha: row.headSha }, tx),
    );
  },

  /** A row whose image run cannot be run again is `failed`, as the run was. */
  async failImage(row: PreviewDeployment): Promise<void> {
    await commitSettled(row, ['building'], 'failed', {
      failureReason: imageFailureReason('failure'),
      imageRerunRunId: null,
    });
  },

  /**
   * Start the head's release: its app, its database branch, the release itself.
   * Acts only on a row still `starting` at `headSha`; records each resource on
   * the row as it is made. A refusal a person can act on (no manifest, a bad
   * field, a target that cannot run the app) settles the row `failed` with it.
   */
  async start(previewId: string, headSha: string): Promise<PreviewStartResult> {
    const read = await readPreview(previewId);
    if (!read || read.row.state !== 'starting' || read.row.headSha !== headSha) {
      return { status: 'skipped' };
    }
    const { row, subject } = read;
    if (!isEnabled(subject)) return { status: 'skipped' };
    const port = getHostingDeployPort(subject.hostingTarget);
    const coordinates = coordinatesOf(subject);
    try {
      const environment = { kind: 'preview' as const, pullRequest: row.pullRequestNumber };
      const app = await port.ensureApp({ repositoryId: subject.id, environment });
      await record(row, ['starting'], { flyAppName: app.appRef });

      let databaseEnv: readonly ReleaseEnvVar[] = [];
      if (NEON_PREVIEW_TARGETS.includes(subject.hostingTarget)) {
        const database = await ensurePreviewDatabase(subject.id);
        const created = await createPreviewBranch(database, row.pullRequestNumber);
        await record(row, ['starting'], {
          neonProjectId: database.databaseRef,
          neonBranchId: created.branch.branchRef,
        });
        databaseEnv = created.env;
      }

      const manifest = await manifestAt(coordinates, row.headSha);
      const { imageRepository } = await port.ensurePushNamespace({
        repositoryId: subject.id,
        kind: 'preview',
      });
      const handle = await port.deploy({
        appRef: app.appRef,
        environment,
        artifact: { kind: 'image', ref: `${imageRepository}:${row.headSha}` },
        runtime: previewRuntime(manifest),
        env: previewEnvironment({
          previewId: row.id,
          host: row.host,
          databaseEnv,
          secretKey: hostingOriginSecretKey(),
        }),
        idle:
          subject.hostingTarget === 'aws'
            ? { mode: 'always_on' }
            : { mode: 'suspend', idleSeconds: PREVIEW_IDLE_SECONDS },
        ...(subject.hostingTarget === 'aws' ? { shape: 'container' as const } : {}),
      });
      await record(row, ['starting'], { flyMachineId: handle.providerRef });
      return { status: 'deployed', handle };
    } catch (error) {
      const reason = `Motir could not start the preview: ${messageOf(error)}`;
      await this.settleStart(previewId, headSha, 'unhealthy', reason);
      return { status: 'failed', reason };
    }
  },

  /** One health read of a started release. */
  async checkStart(handle: ReleaseHandle): Promise<PreviewHealth> {
    const description = await getHostingDeployPort(handle.target).describe(handle);
    if (description.state === 'healthy') return 'healthy';
    if (description.state === 'deploying' || description.state === 'waiting_for_account') {
      return 'pending';
    }
    return 'unhealthy';
  },

  /**
   * Settle a start: `ready`, or `failed` with a reason. The effect the move queues
   * posts it to GitHub. A release that failed its health check is LEFT in place —
   * the port has no stop, and a suspended preview costs nothing — so its logs can
   * be read; closing the pull request, or the next head, replaces it.
   */
  async settleStart(
    previewId: string,
    headSha: string,
    health: 'healthy' | 'unhealthy' | 'timed_out',
    reason?: string,
  ): Promise<{ status: 'ready' | 'failed' | 'skipped' }> {
    const read = await readPreview(previewId);
    if (!read || read.row.headSha !== headSha) return { status: 'skipped' };
    if (health === 'healthy') {
      const ready = await commitSettled(read.row, ['starting'], 'ready');
      return { status: ready ? 'ready' : 'skipped' };
    }
    const failureReason =
      reason ??
      (health === 'timed_out'
        ? `The preview did not pass its health check within ${
            (PREVIEW_START_POLLS * PREVIEW_START_POLL_MS) / 60_000
          } minutes.`
        : 'The preview started but failed its health check.');
    const failed = await commitSettled(read.row, ['starting'], 'failed', { failureReason });
    return { status: failed ? 'failed' : 'skipped' };
  },

  /**
   * Tear a `closed` row's resources down: the app (with its usage), the database
   * branch, then `inactive` on GitHub. Each name is cleared as its resource goes,
   * so a crash part-way leaves exactly what is left for the reaper.
   */
  async teardown(previewId: string): Promise<PreviewTeardownResult> {
    const read = await readPreview(previewId);
    if (!read || read.row.state !== 'closed') return { status: 'skipped', usage: [] };
    const { row, subject } = read;
    // A repository no longer listed in any project, or with no target: nothing
    // here can name the port its app lives on.
    if (!subject?.hostingTarget) return { status: 'unresolvable', usage: [] };
    let usage: ReleaseUsage[] = [];
    if (row.flyAppName) {
      usage = await getHostingDeployPort(subject.hostingTarget).destroyApp({
        appRef: row.flyAppName,
      });
      await record(row, ['closed'], { flyAppName: null, flyMachineId: null });
    }
    if (row.neonBranchId && row.neonProjectId) {
      await deletePreviewBranch({
        database: {
          provider: 'neon',
          applicationRef: previewDatabaseApplicationRef(subject.id),
          databaseRef: row.neonProjectId,
        },
        branchRef: row.neonBranchId,
        name: previewBranchName(row.pullRequestNumber),
      });
      await record(row, ['closed'], { neonBranchId: null });
    }
    if (row.githubDeploymentId) {
      // Cosmetic once the resources are gone, and impossible once the repository
      // has left Motir's org: logged, never a reason to keep the row unfinished.
      await postStatus(row, subject, ['closed'], {
        state: 'inactive',
        description: 'The pull request is closed; its preview is gone',
      }).catch((error: unknown) => {
        console.warn('[previewLifecycle] inactive status not posted', {
          previewId,
          error: messageOf(error),
        });
      });
    }
    return { status: 'torn_down', usage };
  },

  /**
   * The takeover's step, AFTER enablement's `disable` and before the transfer:
   * close and tear down every preview of the repository, then destroy its preview
   * image app (Fly) and its Neon preview project. `pushNamespace` is read by the
   * saga before `disable` clears it.
   *
   * A row whose mirror is gone (its repository was deleted) has no preview rows
   * left, but its image app and preview project may still run: with a push
   * namespace those two are still destroyed.
   */
  async teardownRepository(
    projectRepoId: string,
    input: { pushNamespace: string | null },
  ): Promise<PreviewRepositoryTeardownResult> {
    const found = await withSystemContext(async (tx) => {
      const found = await projectRepoRepository.findPreviewLifecycleSubjectInTx(projectRepoId, tx);
      if (!found) return null;
      if (!found.githubRepo) {
        return input.pushNamespace ? { subject: found, closed: 0, ids: [] } : null;
      }
      const subject = found as Subject;
      const live = await previewDeploymentRepository.listOpenForRepo(subject.githubRepo.id, tx);
      const closed: PreviewDeployment[] = [];
      for (const row of live) {
        // The row's own workspace (MOTIR-10219): no system-only write.
        await bindWorkspaceContext(tx, row.workspaceId);
        const moved = await previewDeploymentRepository.transition(
          row.id,
          LIVE_PREVIEW_STATES,
          'closed',
          {},
          tx,
        );
        if (moved) closed.push(moved);
      }
      const unfinished = await previewDeploymentRepository.listUnfinishedTeardowns(tx, {
        repoId: subject.githubRepo.id,
      });
      return { subject, closed: closed.length, ids: unfinished.map((r) => r.id) };
    });
    if (!found) return { closed: 0, usage: [] };

    const usage: ReleaseUsage[] = [];
    for (const id of found.ids) usage.push(...(await this.teardown(id)).usage);

    const { subject } = found;
    if (subject.hostingTarget === 'fly' && input.pushNamespace) {
      usage.push(
        ...(await getHostingDeployPort('fly').destroyApp({ appRef: input.pushNamespace })),
      );
    }
    if (subject.hostingTarget && NEON_PREVIEW_TARGETS.includes(subject.hostingTarget)) {
      // Created at enablement; the create is idempotent, so this finds it.
      await deletePreviewDatabase(await ensurePreviewDatabase(subject.id));
    }
    return { closed: found.closed, usage };
  },

  /**
   * The reaper: finish every teardown a crash interrupted; for every live row
   * untouched for an hour, close it when its repository's previews are off or
   * its pull request is no longer open on GitHub, announce it when GitHub
   * was never told it is building, and fail it when its start, or the wait to run
   * its image workflow again, was abandoned.
   */
  async reap(input: { now?: () => Date } = {}): Promise<PreviewReapResult> {
    const now = (input.now ?? (() => new Date()))();
    const counts = { teardownsFinished: 0, closed: 0, announced: 0, startsAbandoned: 0, failed: 0 };

    const scan = await withSystemContext(async (tx) => ({
      unfinished: await previewDeploymentRepository.listUnfinishedTeardowns(tx),
      stale: await previewDeploymentRepository.listStale(
        new Date(now.getTime() - PREVIEW_REAP_RECHECK_MS),
        tx,
      ),
    }));

    for (const row of scan.unfinished) {
      try {
        const result = await this.teardown(row.id);
        if (result.status === 'torn_down') counts.teardownsFinished += 1;
      } catch (error) {
        counts.failed += 1;
        console.warn('[previewLifecycle] reaper teardown failed', {
          previewId: row.id,
          error: messageOf(error),
        });
      }
    }

    for (const row of scan.stale) {
      try {
        const read = await readPreview(row.id);
        if (!read) continue;
        const { subject } = read;
        const open = isEnabled(subject)
          ? await previewDeploymentsClient.isPullRequestOpen(
              coordinatesOf(subject),
              row.pullRequestNumber,
            )
          : false;
        if (!open) {
          const closed = await commitTransition(row, LIVE_PREVIEW_STATES, 'closed');
          if (closed) {
            counts.closed += 1;
            await this.teardown(row.id);
          }
          continue;
        }
        if (row.state === 'building' && row.imageRerunRunId) {
          // An hour and the network is not back, or its job was lost.
          await this.failImage(row);
          counts.startsAbandoned += 1;
        } else if (awaitsAnnounce(row)) {
          const result = await this.runEffect(row.id, 'announce');
          if (result.status === 'announced') counts.announced += 1;
        } else if (row.state === 'starting') {
          // An hour untouched is far past the start job's own bound: abandoned.
          const settled = await this.settleStart(row.id, row.headSha, 'timed_out');
          if (settled.status === 'failed') counts.startsAbandoned += 1;
        } else {
          // Checked and still open: move it to the back of the scan, so a
          // long-lived preview does not hold the scan's first rows forever.
          await withWorkspaceServiceContext(row.workspaceId, (tx) =>
            previewDeploymentRepository.touch(row.id, row.state, tx),
          );
        }
      } catch (error) {
        counts.failed += 1;
        console.warn('[previewLifecycle] reaper pass failed for a preview', {
          previewId: row.id,
          error: messageOf(error),
        });
      }
    }
    return counts;
  },
};
