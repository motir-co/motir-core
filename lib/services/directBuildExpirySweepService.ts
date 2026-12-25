import { motirOwnedOrgLogins } from '@/lib/ciMetering/ownedOrgs';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import { revokeGatewayAppKey } from '@/lib/gateway/appKeyClient';
import { isMotirHostedOwner } from '@/lib/git/hostOwnership';
import { archiveMotirRepository } from '@/lib/github/repoArchive';
import type { ProjectRepoWithRealized } from '@/lib/mappers/projectRepoMappers';
import { canTransition } from '@/lib/projectRepos/transitions';
import { isOrganizationSeedSource } from '@/lib/projectRepos/vocabulary';
import { githubInstallationRepository } from '@/lib/repositories/githubInstallationRepository';
import {
  hostedApplicationRepository,
  type HostedApplicationTeardown,
} from '@/lib/repositories/hostedApplicationRepository';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { buildDirectlyExpiryService } from '@/lib/services/buildDirectlyExpiryService';
import { buildRecordService } from '@/lib/services/buildRecordService';
import { productionTeardownService } from '@/lib/services/productionTeardownService';
import {
  TAKEOVER_STATES,
  takeoverReleaseExclusionService,
} from '@/lib/services/takeoverReleaseExclusionService';
import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE EXPIRY SWEEP (Story MOTIR-8365 · MOTIR-13397): it takes down each directly built app
// whose expiry has passed, in one fixed order:
//
//   1. revoke the app's gateway key, so it can spend nothing more;
//   2. destroy the running release, delete its production database, and only then mark the
//      application no longer served;
//   3. archive the repository Motir created and mark its row released;
//   4. mark the build record expired.
//
// Before step 1 the record is marked as being released. The builder's standing is asked only
// before that mark: once an app has lost its key or its release it cannot be given back, so a
// plan bought in between changes nothing and the next fire finishes the release.
//
// A release begins only on a standing that was READ. When the plan cannot be read the builder
// may be paying, so the record is left due and the next fire asks again.
//
// Every step reads the state it acts on, so a release cut off anywhere is finished by the
// next fire with nothing done twice; the record leaves the due set only at step 4.
//
// ⚠️ THE DATABASE IS DELETED AND NO COPY IS KEPT (MOTIR-13409): an expired app is gone, and
// so is what its visitors entered into it. A takeover is the path that keeps a final export.
// The delete runs while the application still reads `live`, because that state is the only
// record that the database is Motir's to delete: an application a takeover handed over reads
// `handed_over` too, and its database left with it.
//
// ⚠️ THE ADDRESS IS KEPT. Nothing here clears `productionAddress` or the slug: the host still
// resolves to this application, which is how the address can say the app has expired.
//
// ⚠️ THE ONLY QUESTION ASKED IS WHETHER THE RECORD'S EXPIRY HAS PASSED. Not the project's
// kind, not the hosting use case, not how long a lifetime is.

/** One due record. The workspace travels beside the id: the record's DTO drops it, and every
 *  read and write of a record needs it bound. */
export interface DueBuildRecord {
  recordId: string;
  workspaceId: string;
}

export type ReleaseOutcome =
  | 'released'
  /** The builder pays now, so the expiry was lifted instead. */
  | 'lifted'
  /** Someone else finished it, or its expiry was moved or lifted meanwhile. */
  | 'not_due'
  /** The builder's plan could not be read; the record stays due and the next fire asks again. */
  | 'standing_unreadable'
  /** A takeover is moving the application; its own flow ends that. */
  | 'in_takeover';

interface Target {
  repository: ProjectRepoWithRealized | null;
  application: HostedApplicationTeardown | null;
}

async function readTarget(record: BuildRecordDTO, workspaceId: string): Promise<Target> {
  const { repositoryId } = record;
  if (repositoryId === null) return { repository: null, application: null };
  return withWorkspaceServiceContext(workspaceId, async (tx) => ({
    repository: await projectRepoRepository.findById(repositoryId, workspaceId, tx),
    application: await hostedApplicationRepository.findTeardownByProjectRepository(
      repositoryId,
      tx,
    ),
  }));
}

/**
 * The application as it stands NOW, when it is still Motir's to take down: `live`. A takeover
 * that holds it answers `in_takeover`; null means there is nothing of Motir's left to act on
 * (no application, or one handed over already, which may be running in the organisation's own
 * account with its database).
 */
async function readLive(
  application: HostedApplicationTeardown | null,
  workspaceId: string,
): Promise<HostedApplicationTeardown | 'in_takeover' | null> {
  if (!application) return null;
  const current = await withWorkspaceServiceContext(workspaceId, (tx) =>
    hostedApplicationRepository.findTeardownById(application.id, tx),
  );
  if (current && TAKEOVER_STATES.includes(current.state)) return 'in_takeover';
  return current?.state === 'live' ? current : null;
}

/**
 * Step 2. Neither provider half can be undone, so each acts on its own fresh read: the
 * destroy makes several outward calls, and a takeover that takes the application during
 * them keeps its database for its own final export.
 *
 * Each half records what it did before it returns, and the state is written last. A step cut
 * off anywhere therefore finds the application still `live` on the next fire and resumes at
 * the half that is left, reaching nothing at the provider twice in effect.
 */
async function stopServing(
  application: HostedApplicationTeardown | null,
  workspaceId: string,
  now: Date,
): Promise<'done' | 'in_takeover'> {
  const toDestroy = await readLive(application, workspaceId);
  if (toDestroy === 'in_takeover') return 'in_takeover';
  if (!toDestroy) return 'done';
  await productionTeardownService.removeProductionApp(toDestroy, workspaceId);

  const toDelete = await readLive(toDestroy, workspaceId);
  if (toDelete === 'in_takeover') return 'in_takeover';
  if (!toDelete) return 'done';
  await productionTeardownService.deleteProductionDatabase(toDelete, workspaceId);
  await withWorkspaceServiceContext(workspaceId, (tx) =>
    hostedApplicationRepository.setStateIfIn(
      toDelete.id,
      ['live'],
      'handed_over',
      { handedOverAt: now },
      tx,
    ),
  );
  return 'done';
}

/** GitHub's own id for the installation a mirror row names (MOTIR-10062). */
async function hostInstallationId(installationRowId: string): Promise<string> {
  const ids = await withSystemContext((tx) =>
    githubInstallationRepository.findHostInstallationIdsByIds([installationRowId], tx),
  );
  const id = ids.get(installationRowId);
  if (!id) {
    throw new Error('the GitHub installation this repository lives in is no longer on record');
  }
  return id;
}

/**
 * Step 3. A row the organisation brought, one never realised on GitHub, one in any state but
 * `created` and one whose repository has left Motir's org hold nothing of Motir's to archive.
 */
async function archiveRepository(
  repository: ProjectRepoWithRealized | null,
  workspaceId: string,
): Promise<void> {
  const mirror = repository?.githubRepo;
  if (!repository || !mirror) return;
  if (isOrganizationSeedSource(repository.seedSource)) return;
  if (!canTransition(repository.state, 'released')) return;
  if (!isMotirHostedOwner(mirror.owner, await motirOwnedOrgLogins())) return;

  await archiveMotirRepository({
    installationId: await hostInstallationId(mirror.installationId),
    owner: mirror.owner,
    repo: mirror.name,
  });
  await withWorkspaceServiceContext(workspaceId, async (tx) => {
    const current = await projectRepoRepository.findById(repository.id, workspaceId, tx);
    if (!current || !canTransition(current.state, 'released')) return;
    await projectRepoRepository.update(current.id, { state: 'released' }, tx);
  });
}

/** At most one page of due records per workspace: what a fire releases leaves the due set. */
async function listDue(now: Date = new Date()): Promise<DueBuildRecord[]> {
  const workspaceIds = await withSystemContext((tx) => workspaceRepository.listIds(tx));
  const due: DueBuildRecord[] = [];
  for (const workspaceId of workspaceIds) {
    const records = await buildRecordService.listDueForExpiry(now, { workspaceId });
    due.push(...records.map(({ id }) => ({ recordId: id, workspaceId })));
  }
  return due;
}

/** Release one due record's app. Throws when a step fails; the record then stays due. */
async function releaseOne(due: DueBuildRecord, now: Date = new Date()): Promise<ReleaseOutcome> {
  const { recordId, workspaceId } = due;
  const scope = { workspaceId };
  // The standing first: it is also what catches a plan stored since the expiry was written.
  const { record, standingUnreadable } = await buildDirectlyExpiryService.reapplyExpiryForStanding(
    recordId,
    scope,
    now,
  );
  if (record.expiresAt === null) return 'lifted';
  if (record.expiredAt !== null || record.expiresAt > now) return 'not_due';

  if (standingUnreadable) {
    console.warn('[directBuildExpirySweep] the plan could not be read; the next sweep asks again', {
      recordId,
    });
    return 'standing_unreadable';
  }

  const { repository, application } = await readTarget(record, workspaceId);
  if (application && TAKEOVER_STATES.includes(application.state)) return 'in_takeover';

  // The mark and a lift are guarded against each other, so exactly one of them wins. So are
  // the mark and a takeover: the mark is written under the application's lock, only while no
  // takeover holds it, and from then on it is what refuses one (MOTIR-13526).
  if (record.releaseStartedAt === null) {
    const begun = await buildRecordService.beginRelease(recordId, now, scope, async (tx) =>
      application
        ? takeoverReleaseExclusionService.lockAndCheckTakeover(application.id, tx)
        : false,
    );
    if (begun.held) return 'in_takeover';
    if (!begun.moved && begun.record.releaseStartedAt === null) return 'not_due';
  }

  if (record.gatewayKeyRef !== null) await revokeGatewayAppKey(record.gatewayKeyRef);
  // A takeover may take the application at any point from here; the record then stays due.
  if ((await stopServing(application, workspaceId, now)) === 'in_takeover') return 'in_takeover';
  await archiveRepository(repository, workspaceId);
  const { moved } = await buildRecordService.markExpired(recordId, now, scope);
  return moved ? 'released' : 'not_due';
}

/** What a failed release logs and answers: one record's failure never ends the run. */
async function tryReleaseOne(
  due: DueBuildRecord,
  now: Date = new Date(),
): Promise<{ outcome: ReleaseOutcome | 'failed' }> {
  try {
    return { outcome: await releaseOne(due, now) };
  } catch (err) {
    console.error('[directBuildExpirySweep] a release failed; the next sweep retries it', {
      recordId: due.recordId,
      detail: err instanceof Error ? err.name : 'unknown',
    });
    return { outcome: 'failed' };
  }
}

export interface ExpirySweepResult {
  selected: number;
  released: number;
  failed: number;
}

/** One whole pass, for a caller that is not the job engine. */
async function sweep(options: { now?: Date } = {}): Promise<ExpirySweepResult> {
  const now = options.now ?? new Date();
  const due = await listDue(now);
  const result: ExpirySweepResult = { selected: due.length, released: 0, failed: 0 };
  for (const record of due) {
    const { outcome } = await tryReleaseOne(record, now);
    if (outcome === 'released' || outcome === 'failed') result[outcome] += 1;
  }
  return result;
}

export const directBuildExpirySweepService = { listDue, releaseOne, tryReleaseOne, sweep };
