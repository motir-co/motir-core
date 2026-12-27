import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import type {
  ProjectAppSurfaceCreditBand,
  ProjectAppSurfaceCreditDto,
  ProjectAppSurfaceDto,
} from '@/lib/dto/projectAppSurface';
import { creditsFromAppQuota } from '@/lib/appSurface/appCredits';
import { ProjectAppSurfaceReadError } from '@/lib/appSurface/errors';
import { readGatewayAppKeySpend, type GatewayAppKeySpend } from '@/lib/gateway/appKeyClient';
import { limitsFor } from '@/lib/hosting/buildDirectlyLimits';
import { expiredAppKeptForHours } from '@/lib/hosting/expiredApp';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { projectRepository } from '@/lib/repositories/projectRepository';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { projectAccessService, type AccessActorContext } from '@/lib/services/projectAccessService';
import { withWorkspaceContext } from '@/lib/workspaces/context';

// The read the app's own surface stands on (Story MOTIR-13134 · MOTIR-13451): the app's
// name, its credit figures, whether its build is still being set up, and its expiry. It
// writes nothing and renders nothing.
//
// ⚠️ `null` MEANS ONE THING: the active project does not own this build record (another
// project's, another workspace's, no record, or a project that cannot be loaded). A read
// that FAILED throws `ProjectAppSurfaceReadError`, so the page draws its read error with
// Try again and never the not-found state.
//
// ⚠️ THE GATE COMES FIRST. `assertPermission(…, 'project:browse')` runs before any record
// is read, so a member who cannot browse the project learns nothing about it. It is the
// shipped project access policy and no second rule.
//
// ⚠️ AN EXPIRED APP ANSWERS ITS NAME AND ITS EXPIRY, AND NOTHING ELSE IS READ (MOTIR-13404,
// design notes §21.3). Its key was revoked when it was taken down, so there is no figure to
// read, and a gateway that cannot answer must not hide that the app expired.
//
// ⚠️ THE FIGURES ARE READ ON THE SERVER AND SHOWN IN CREDITS. The debit is the gateway's
// own record for the app's key. The percentage and the band are computed from the raw
// quota, and only then are the two figures turned into whole credits.

/** The share of its cap at which an app reads as near its limit (design notes §16.7). */
export const PROJECT_APP_NEAR_BUDGET_FRACTION = 0.8;

const NEAR_LIMIT_PERCENT = Math.round(PROJECT_APP_NEAR_BUDGET_FRACTION * 100);

function bandOf(spentQuota: number, capQuota: number): ProjectAppSurfaceCreditBand {
  if (capQuota <= 0 || spentQuota >= capQuota) return 'reached';
  return spentQuota / capQuota >= PROJECT_APP_NEAR_BUDGET_FRACTION ? 'near_limit' : 'normal';
}

/** The credit block's figures from the raw quota. A null cap is an app with no cap. */
function toCredit(spentQuota: number, capQuota: number | null): ProjectAppSurfaceCreditDto {
  const spent = creditsFromAppQuota(spentQuota);
  if (capQuota === null) {
    return {
      spent,
      cap: null,
      percent: null,
      band: 'normal',
      source: 'plan',
      nearLimitPercent: NEAR_LIMIT_PERCENT,
    };
  }
  return {
    spent,
    cap: creditsFromAppQuota(capQuota),
    percent: capQuota > 0 ? Math.round((spentQuota / capQuota) * 100) : 0,
    band: bandOf(spentQuota, capQuota),
    source: 'free_allowance',
    nearLimitPercent: NEAR_LIMIT_PERCENT,
  };
}

/**
 * The cap in quota units. An organisation with a plan gives the app none, and so does a key
 * the gateway holds with no ceiling, whatever the limits table answers now: that key spends
 * the organisation's credits, and its remainder is not a budget (the plan may have lapsed, or
 * could not be read, since the key was minted or lifted). Otherwise the cap is the budget the
 * app's own key has, because that is where the gateway stops it; before a key is minted it
 * is the limits table's number.
 */
function capQuotaOf(tableBudget: number | null, spend: GatewayAppKeySpend | null): number | null {
  if (tableBudget === null || spend?.unlimitedQuota) return null;
  return spend ? spend.usedQuota + spend.remainingQuota : tableBudget;
}

/** The credit figures. A record with no key yet has spent nothing and sends no request. */
async function readCredit(
  record: BuildRecordDTO,
  workspaceId: string,
): Promise<ProjectAppSurfaceCreditDto> {
  const keyRef = record.gatewayKeyRef;
  try {
    const [limits, spend] = await Promise.all([
      limitsFor({ userId: record.userId, workspaceId }),
      keyRef === null ? null : readGatewayAppKeySpend(keyRef),
    ]);
    return toCredit(spend?.usedQuota ?? 0, capQuotaOf(limits.perAppCreditBudget, spend));
  } catch (err) {
    console.error('[projectAppSurfaceService] the app credit figure could not be read', {
      buildRecordId: record.id,
      detail: err instanceof Error ? err.name : 'unknown',
    });
    throw new ProjectAppSurfaceReadError(err);
  }
}

/**
 * The app's name, as stored: the realized repository's name, else the repository row's
 * authored name, else the project's name. Null when the project cannot be loaded.
 */
async function readName(
  record: BuildRecordDTO,
  projectId: string,
  actor: AccessActorContext,
): Promise<string | null> {
  const { userId, workspaceId } = actor;
  return withWorkspaceContext({ userId, workspaceId, projectId }, async (tx) => {
    const project = await projectRepository.findById(projectId, tx);
    if (!project) return null;
    const row = record.repositoryId
      ? await projectRepoRepository.findById(record.repositoryId, workspaceId, tx)
      : null;
    const name = row?.githubRepo?.name ?? row?.name ?? '';
    return name.trim() === '' ? project.name : name;
  });
}

/** True while the launch runs, and after it while the generation job has not ended. */
async function readStarting(
  record: BuildRecordDTO,
  projectId: string,
  workspaceId: string,
): Promise<boolean> {
  if (record.outcome === 'launching') return true;
  if (record.generationJobId === null) return false;
  const job = await buildProgressService.readJobProgress(record.generationJobId, projectId, {
    workspaceId,
  });
  return job?.status === 'queued' || job?.status === 'running';
}

/** The record when the actor may browse the project and the project owns it. */
async function readGatedRecord(
  buildRecordId: string,
  projectId: string,
  actor: AccessActorContext,
): Promise<BuildRecordDTO | null> {
  await projectAccessService.assertPermission(projectId, actor, 'project:browse');
  return buildProgressService.readOwnedBuild(buildRecordId, projectId, {
    workspaceId: actor.workspaceId,
  });
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}

export const projectAppSurfaceService = {
  /**
   * What the app's own surface shows for a build record `projectId` owns; null for a record
   * it does not own. An app that was taken down answers its expired state, with no credit
   * read. Throws the gate's refusal for an actor who cannot browse the project, and
   * `ProjectAppSurfaceReadError` when the credit figure cannot be read.
   */
  async readSurface(
    buildRecordId: string,
    projectId: string,
    actor: AccessActorContext,
  ): Promise<ProjectAppSurfaceDto | null> {
    const record = await readGatedRecord(buildRecordId, projectId, actor);
    if (!record) return null;
    if (record.expiredAt !== null) {
      const name = await readName(record, projectId, actor);
      if (name === null) return null;
      return {
        name,
        expired: {
          at: record.expiredAt,
          // Kept until the moment it was due to be taken down, as the page at the app's
          // address says it. A record with no such moment was kept until it was taken down.
          keptForHours: expiredAppKeptForHours({
            claimedAt: record.claimedAt,
            keptUntil: record.expiresAt ?? record.expiredAt,
          }),
        },
      };
    }
    // Together, outside any transaction. The credit read is settled rather than awaited
    // bare so that an ownership answer (no project) is still `null` when it also fails.
    const [name, starting, credit] = await Promise.all([
      readName(record, projectId, actor),
      readStarting(record, projectId, actor.workspaceId),
      settle(readCredit(record, actor.workspaceId)),
    ]);
    if (name === null) return null;
    if (!credit.ok) throw credit.error;
    return { name, starting, expiresAt: record.expiresAt, credit: credit.value, expired: null };
  },

  /**
   * The app's name alone, by the same rule and behind the same browse check. It makes no
   * gateway request, so it answers when the credit figure cannot be read.
   */
  async readSurfaceName(
    buildRecordId: string,
    projectId: string,
    actor: AccessActorContext,
  ): Promise<string | null> {
    const record = await readGatedRecord(buildRecordId, projectId, actor);
    return record ? readName(record, projectId, actor) : null;
  },
};
