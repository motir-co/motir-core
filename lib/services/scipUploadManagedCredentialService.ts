import { withSystemContext, withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import {
  repositoryActionsConfigClient,
  type RepositoryCoordinates,
} from '@/lib/github/repositoryActionsConfig';
import { isMotirHostedOwner } from '@/lib/git/hostOwnership';
import { motirOwnedOrgLogins } from '@/lib/ciMetering/ownedOrgs';
import {
  listCodeGraphUploadCredentials,
  mintCodeGraphUploadCredential,
  revokeCodeGraphUploadCredential,
  type CodeGraphUploadCredential,
  type CodeGraphUploadCredentialScope,
} from '@/lib/ai/motirAiClient';
import { MotirAiCodeGraphRefusedError } from '@/lib/ai/errors';
import {
  CODEGRAPH_REPOSITORY_ID_VARIABLE,
  CODEGRAPH_UPLOAD_URL_VARIABLE,
  SCIP_UPLOAD_TOKEN_SECRET,
} from '@/lib/codeGraph/scipUploadActionsNames';
import { ACTIONS_WRITE_BUDGET, coordinatesOf } from '@/lib/services/scipUploadCredentialService';

// MOTIR MAINTAINS A HOSTED REPOSITORY'S SCIP UPLOAD CREDENTIAL ITSELF (Story
// MOTIR-12262 · MOTIR-12357). Nobody mints, sees or revokes it: a person's routes
// refuse a hosted row (`scip_upload_credential_managed_by_motir`, MOTIR-12339), and
// the Repositories room shows a hosted repository nothing about it (design §20).
//
// ONE PASS over one row, from two triggers: the `maintain-scip-upload-credential`
// step after a first index publishes, and the hourly sweep
// `system.scip-upload-credential-maintenance`. The pass is idempotent and resumable;
// whatever a pass left unfinished, the next one finishes.
//
// THE ORDER IS THE CORRECTNESS. Three systems are written — the code graph (a
// credential), GitHub (the secret and two variables) and the row — and each can fail
// between any two writes:
//
//   1. CLAIM the row (a conditional write), so two passes never overlap.
//   2. LIST the repository's credentials at the code graph. Not registered ⇒ the row
//      waits; nothing is minted and nothing is written to GitHub.
//   3. RECONCILE before any mint: every live credential other than the installed one
//      is Motir's leftover (a mint whose answer was lost, a pending credential whose
//      install did not finish, an old one whose revoke failed) and is revoked now. So
//      the repository holds at most the installed one, and a mint makes it two —
//      never more, and never near motir-ai's limit of five.
//   4. READ PRESENCE of the secret (GitHub never returns its value).
//   5. INSTALL or ROTATE when nothing live is installed, the secret is gone, or the
//      previous pass died with a credential pending (its token may or may not have
//      reached the secret, and nobody can read it back to find out): mint, record the
//      PENDING id (committed on its own), then under the row lock re-check that no
//      takeover or delete started, write the secret and record the installed id in
//      the same transaction.
//   6. VARIABLES, to the values the mint answered (recorded on the row, since the
//      list answers neither). `ensureVariable` re-writes only a missing or drifted one.
//   7. REVOKE the credential the rotation replaced.
//   8. SETTLE: installed, no repair step, claim released.
//
// Any failure records `repairing` with the step that did not complete, and every
// progress write is committed on its own so a later failure cannot roll it back.
//
// NEVER A TOKEN: no row column, log line, step result or answer here carries one. The
// minted token goes from motir-ai's answer straight into GitHub's sealed secret.

/** The credential's name in the code graph's own list, so its owner is obvious. */
export const MANAGED_CREDENTIAL_NAME = 'motir-managed';

/** How long a pass holds its claim. A pass is a handful of HTTP calls; a claim that
 *  outlives a dead pass only delays the next sweep's pass on that one row. */
export const MAINTENANCE_CLAIM_MS = 10 * 60_000;

export type ScipUploadRepairStep = 'mint' | 'secret' | 'variables' | 'revoke_old';

export type ScipUploadManagedPassOutcome =
  | {
      rowId: string;
      outcome: 'skipped';
      reason: 'gone' | 'no_repository' | 'not_hosted' | 'takeover' | 'deleting' | 'claimed';
    }
  | { rowId: string; outcome: 'waiting' }
  | {
      rowId: string;
      outcome: 'installed';
      action: 'installed' | 'rotated' | 'repaired' | 'unchanged';
    }
  | { rowId: string; outcome: 'repairing'; step: ScipUploadRepairStep };

export interface ScipUploadManagedSummary {
  scanned: number;
  installed: number;
  waiting: number;
  repairing: number;
  skipped: number;
}

/** A pass stopped because a takeover or a hosted delete started under it. */
class StoppedForHandover extends Error {
  constructor(readonly reason: 'takeover' | 'deleting') {
    super(reason);
  }
}

function summarize(outcomes: ScipUploadManagedPassOutcome[]): ScipUploadManagedSummary {
  const summary: ScipUploadManagedSummary = {
    scanned: outcomes.length,
    installed: 0,
    waiting: 0,
    repairing: 0,
    skipped: 0,
  };
  for (const o of outcomes) {
    if (o.outcome === 'installed') summary.installed += 1;
    else if (o.outcome === 'waiting') summary.waiting += 1;
    else if (o.outcome === 'repairing') summary.repairing += 1;
    else summary.skipped += 1;
  }
  return summary;
}

/** The error's class and message, for a log line — never a value a call carried. */
function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : String(err);
}

function isNotRegistered(err: unknown): boolean {
  return (
    err instanceof MotirAiCodeGraphRefusedError &&
    err.problemCode === 'codegraph_repository_not_registered'
  );
}

async function record(
  rowId: string,
  workspaceId: string,
  patch: Parameters<typeof projectRepoRepository.setScipUploadManagedState>[1],
): Promise<void> {
  await withWorkspaceServiceContext(workspaceId, (tx) =>
    projectRepoRepository.setScipUploadManagedState(rowId, patch, tx),
  );
}

type Subject = NonNullable<
  Awaited<ReturnType<typeof projectRepoRepository.findScipUploadManagedSubjectInTx>>
>;

/** Steps 2–8 on a claimed row. Throws only through `step`, which the caller records. */
async function maintain(
  row: Subject & { githubRepo: NonNullable<Subject['githubRepo']> },
  scope: CodeGraphUploadCredentialScope,
  progress: { step: ScipUploadRepairStep },
): Promise<ScipUploadManagedPassOutcome> {
  // 2 · List. A not-registered refusal is the code graph not knowing the repository
  // yet: the row waits, and the pass after it is registered installs.
  progress.step = 'mint';
  let credentials: CodeGraphUploadCredential[];
  try {
    credentials = await listCodeGraphUploadCredentials(scope);
  } catch (err) {
    if (!isNotRegistered(err)) throw err;
    await record(row.id, row.workspaceId, { state: 'waiting_for_code_graph', repairStep: null });
    return { rowId: row.id, outcome: 'waiting' };
  }

  // 3 · Reconcile, before any mint.
  const installedId = row.scipUploadInstalledCredentialId;
  progress.step = 'revoke_old';
  for (const credential of credentials) {
    if (credential.revokedAt !== null || credential.credentialId === installedId) continue;
    await revokeCodeGraphUploadCredential({ ...scope, credentialId: credential.credentialId });
  }
  const diedPending = row.scipUploadPendingCredentialId !== null;
  if (diedPending) await record(row.id, row.workspaceId, { pendingCredentialId: null });
  const installedLive =
    installedId !== null &&
    credentials.some((c) => c.credentialId === installedId && c.revokedAt === null);

  // 4 · Presence of the secret.
  progress.step = 'secret';
  const coordinates: RepositoryCoordinates = await coordinatesOf(row.githubRepo);
  const secretPresent = installedLive
    ? await repositoryActionsConfigClient.hasSecret(coordinates, SCIP_UPLOAD_TOKEN_SECRET)
    : false;
  const valuesRecorded = row.scipUploadCodegraphRepositoryId !== null && row.scipUploadUrl !== null;

  let repositoryId = row.scipUploadCodegraphRepositoryId;
  let uploadUrl = row.scipUploadUrl;
  let replaced: string | null = null;
  const needsInstall = !installedLive || !secretPresent || diedPending || !valuesRecorded;

  // 5 · Install or rotate.
  if (needsInstall) {
    progress.step = 'mint';
    let minted;
    try {
      minted = await mintCodeGraphUploadCredential({ ...scope, name: MANAGED_CREDENTIAL_NAME });
    } catch (err) {
      if (!isNotRegistered(err)) throw err;
      await record(row.id, row.workspaceId, { state: 'waiting_for_code_graph', repairStep: null });
      return { rowId: row.id, outcome: 'waiting' };
    }
    repositoryId = minted.repositoryId;
    uploadUrl = minted.uploadUrl;
    await record(row.id, row.workspaceId, {
      state: 'repairing',
      repairStep: 'secret',
      pendingCredentialId: minted.credentialId,
      codegraphRepositoryId: minted.repositoryId,
      uploadUrl: minted.uploadUrl,
    });

    progress.step = 'secret';
    const written = await withWorkspaceServiceContext(
      row.workspaceId,
      async (tx) => {
        const locked = await projectRepoRepository.findForScipUploadUpdate(row.id, tx);
        if (!locked) return 'deleting' as const;
        if (locked.takeoverState !== null) return 'takeover' as const;
        if (locked.hostedDeletionStartedAt !== null) return 'deleting' as const;
        await repositoryActionsConfigClient.putSecret(
          coordinates,
          SCIP_UPLOAD_TOKEN_SECRET,
          minted.token,
        );
        await projectRepoRepository.setScipUploadInstalledCredential(
          row.id,
          minted.credentialId,
          tx,
        );
        await projectRepoRepository.setScipUploadManagedState(
          row.id,
          { pendingCredentialId: null, repairStep: 'variables' },
          tx,
        );
        return 'written' as const;
      },
      ACTIONS_WRITE_BUDGET,
    );
    if (written !== 'written') {
      // A handover started after the claim. Nothing was written to GitHub; the
      // credential just minted has no holder, so it goes now. The takeover's own
      // step revokes every live credential too, so a failure here leaks nothing.
      await revokeCodeGraphUploadCredential({ ...scope, credentialId: minted.credentialId }).catch(
        () => undefined,
      );
      await record(row.id, row.workspaceId, { pendingCredentialId: null });
      throw new StoppedForHandover(written);
    }
    if (installedLive) replaced = installedId;
  }

  // 6 · Variables, to the recorded values.
  progress.step = 'variables';
  const outcomes = [
    await repositoryActionsConfigClient.ensureVariable(
      coordinates,
      CODEGRAPH_REPOSITORY_ID_VARIABLE,
      repositoryId!,
    ),
    await repositoryActionsConfigClient.ensureVariable(
      coordinates,
      CODEGRAPH_UPLOAD_URL_VARIABLE,
      uploadUrl!,
    ),
  ];

  // 7 · Revoke what the rotation replaced.
  if (replaced) {
    progress.step = 'revoke_old';
    await revokeCodeGraphUploadCredential({ ...scope, credentialId: replaced });
  }

  // 8 · Settle.
  await record(row.id, row.workspaceId, { state: 'installed', repairStep: null });
  const action = needsInstall
    ? installedId === null
      ? 'installed'
      : 'rotated'
    : outcomes.some((o) => o !== 'unchanged')
      ? 'repaired'
      : 'unchanged';
  return { rowId: row.id, outcome: 'installed', action };
}

export const scipUploadManagedCredentialService = {
  /**
   * ONE maintenance pass over one row. Never throws for a failure it can record: a
   * failed step leaves the row `repairing` with that step named, and the next pass
   * finishes the work.
   */
  async maintainRow(rowId: string, now: Date = new Date()): Promise<ScipUploadManagedPassOutcome> {
    const found = await withSystemContext(async (tx) => {
      const row = await projectRepoRepository.findScipUploadManagedSubjectInTx(rowId, tx);
      if (!row) return null;
      return {
        row,
        organizationId: await workspaceRepository.findOrganizationId(row.workspaceId, tx),
      };
    });
    if (!found) return { rowId, outcome: 'skipped', reason: 'gone' };
    const { row, organizationId } = found;
    const githubRepo = row.githubRepo;
    if (!githubRepo || !organizationId)
      return { rowId, outcome: 'skipped', reason: 'no_repository' };
    if (!isMotirHostedOwner(githubRepo.owner, await motirOwnedOrgLogins())) {
      return { rowId, outcome: 'skipped', reason: 'not_hosted' };
    }
    if (row.takeoverState !== null) return { rowId, outcome: 'skipped', reason: 'takeover' };
    if (row.hostedDeletionStartedAt !== null)
      return { rowId, outcome: 'skipped', reason: 'deleting' };

    // 1 · Claim.
    const claimed = await withWorkspaceServiceContext(row.workspaceId, (tx) =>
      projectRepoRepository.claimScipUploadMaintenance(
        rowId,
        now,
        new Date(now.getTime() + MAINTENANCE_CLAIM_MS),
        tx,
      ),
    );
    if (!claimed) return { rowId, outcome: 'skipped', reason: 'claimed' };

    const scope: CodeGraphUploadCredentialScope = {
      coreOrganizationId: organizationId,
      repoRef: `${githubRepo.owner}/${githubRepo.name}`,
    };
    const progress: { step: ScipUploadRepairStep } = { step: 'mint' };
    try {
      return await maintain({ ...row, githubRepo }, scope, progress);
    } catch (err) {
      if (err instanceof StoppedForHandover)
        return { rowId, outcome: 'skipped', reason: err.reason };
      console.error(
        `[scip-upload-maintenance] row ${rowId} (${scope.repoRef}) stopped at ${progress.step}: ${describe(err)}`,
      );
      try {
        await record(rowId, row.workspaceId, { state: 'repairing', repairStep: progress.step });
      } catch (recordErr) {
        console.error(
          `[scip-upload-maintenance] row ${rowId} could not record repairing: ${describe(recordErr)}`,
        );
      }
      return { rowId, outcome: 'repairing', step: progress.step };
    } finally {
      await record(rowId, row.workspaceId, { claimedUntil: null }).catch(() => undefined);
    }
  },

  /** The hourly sweep: one pass over every row with a realized repository. A row's
   *  failure is recorded on that row and the sweep goes on to the next. */
  async sweep(now: Date = new Date()): Promise<ScipUploadManagedSummary> {
    const ids = await withSystemContext((tx) =>
      projectRepoRepository.listScipUploadManagedRowIdsInTx(tx),
    );
    const outcomes: ScipUploadManagedPassOutcome[] = [];
    for (const id of ids) {
      try {
        const outcome = await this.maintainRow(id, now);
        if (outcome.outcome !== 'skipped' || outcome.reason !== 'not_hosted')
          outcomes.push(outcome);
      } catch (err) {
        console.error(`[scip-upload-maintenance] sweep: row ${id} failed: ${describe(err)}`);
        outcomes.push({ rowId: id, outcome: 'repairing', step: 'mint' });
      }
    }
    return summarize(outcomes);
  },

  /**
   * The pass after a first index of `repoRef` published, over that workspace's rows
   * of the repository. NEVER THROWS, like the first-audit step beside it: a failed
   * pass must not fail or retry an index that succeeded. The sweep finishes it.
   */
  async maintainAfterIndex(input: {
    workspaceId: string;
    repoRef: string;
  }): Promise<ScipUploadManagedSummary & { repoRef: string; lookupFailed?: true }> {
    const [owner, name] = input.repoRef.split('/');
    try {
      const ids = await withWorkspaceServiceContext(input.workspaceId, (tx) =>
        projectRepoRepository.findScipUploadManagedRowIdsForRepository(
          input.workspaceId,
          owner ?? '',
          name ?? '',
          tx,
        ),
      );
      const outcomes: ScipUploadManagedPassOutcome[] = [];
      for (const id of ids) {
        try {
          outcomes.push(await this.maintainRow(id));
        } catch (err) {
          console.error(
            `[scip-upload-maintenance] after index: row ${id} failed: ${describe(err)}`,
          );
          outcomes.push({ rowId: id, outcome: 'repairing', step: 'mint' });
        }
      }
      return { repoRef: input.repoRef, ...summarize(outcomes) };
    } catch (err) {
      console.error(
        `[scip-upload-maintenance] after index: ${input.repoRef} lookup failed: ${describe(err)}`,
      );
      return { repoRef: input.repoRef, lookupFailed: true, ...summarize([]) };
    }
  },
};
