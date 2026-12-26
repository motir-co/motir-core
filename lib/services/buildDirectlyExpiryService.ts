import { withOrgServiceWriteContext } from '@/lib/organizations/context';
import { InvalidBuildRecordError } from '@/lib/buildDirectly/errors';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import { liftGatewayAppKeyQuota } from '@/lib/gateway/appKeyClient';
import { limitsFor } from '@/lib/hosting/buildDirectlyLimits';
import { toBuildRecordDTO } from '@/lib/mappers/buildRecordMappers';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { buildRecordService, type BuildRecordScope } from '@/lib/services/buildRecordService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// Lifting an app's expiry, and re-applying the rule when its builder's standing changes
// (Story MOTIR-8365 · MOTIR-13394).
//
// Two callers, neither with a session: the plan-state push, once a paid plan reads as
// stored, and the expiry sweep, for each record it is about to release. The sweep's call is
// what catches a plan stored after the push. Converting a project to a regular one is NOT a
// caller: the expiry follows who built the app, never the project's kind.
//
// A re-application only ever gives time. It never shortens an expiry, never writes one onto
// a record that has none, never moves one already due (the sweep must still find it) and
// never touches a record already marked expired, or one whose release has begun: an app that
// is half taken down cannot be given back, so its release is finished instead.

// The app's own credit budget follows the same two callers (Story MOTIR-13447 ·
// MOTIR-13555). When the builder's organisation holds a plan, the limits answer carries no
// per-app budget, and the ceiling on the app's EXISTING gateway key is lifted in place: the
// same key, so the app is not rebuilt or redeployed. Nothing is stored about it: the
// gateway's lift changes nothing on a key already lifted, so a repeat is harmless, and no
// column of the build record is written. A budget is only ever removed here, never put
// back, and never on a plan that cannot be read. One key's failure is logged and counted;
// it never fails the pass, the push or the sweep, and the next pass asks again.

export type ExpiryAction = 'released' | 'extended' | 'unchanged';

export interface ExpiryReapplication {
  record: BuildRecordDTO;
  action: ExpiryAction;
  /** The standing was asked for and could not be read. `unchanged` alone cannot say so: it is
   *  also the answer for a free builder, whose overdue app the sweep may take down. */
  standingUnreadable: boolean;
}

export interface OrganizationExpiryPass {
  checked: number;
  released: number;
  extended: number;
}

export type BudgetAction = 'lifted' | 'unchanged' | 'failed';

export interface BudgetReapplication {
  record: BuildRecordDTO;
  action: BudgetAction;
}

export interface OrganizationBudgetPass {
  checked: number;
  /** Records whose key the gateway was asked to lift and answered for. */
  lifted: number;
  failed: number;
}

async function readRecord(recordId: string, scope: BuildRecordScope): Promise<BuildRecordDTO> {
  const row = await withWorkspaceServiceContext(scope.workspaceId, (tx) =>
    buildRecordRepository.findById(recordId, tx),
  );
  if (!row) {
    throw new InvalidBuildRecordError(
      'build_record_not_found',
      'No such build record exists in the workspace.',
    );
  }
  return toBuildRecordDTO(row);
}

/** Lift a record's expiry, so the sweep passes it by. A repeat answers `released: false`. */
async function releaseExpiry(
  recordId: string,
  scope: BuildRecordScope,
): Promise<{ record: BuildRecordDTO; released: boolean }> {
  const { record, moved } = await buildRecordService.recordExpiry(recordId, null, scope);
  return { record, released: moved };
}

/**
 * Ask the gateway to lift one record's key ceiling. Never throws: a failure is logged with
 * the record and the error's name, and answered as `failed`.
 */
async function liftKeyCeiling(record: BuildRecordDTO): Promise<BudgetAction> {
  if (record.gatewayKeyRef === null) return 'unchanged';
  try {
    await liftGatewayAppKeyQuota(record.gatewayKeyRef);
    return 'lifted';
  } catch (err) {
    console.error(
      "[buildDirectlyExpiry] lifting an app key's budget failed; the next pass retries",
      {
        recordId: record.id,
        error: err instanceof Error ? err.name : String(err),
      },
    );
    return 'failed';
  }
}

/** Whether a record's app is still up: it holds a key, is not expired, no release begun. */
function holdsLiveKey(record: BuildRecordDTO): boolean {
  return (
    record.gatewayKeyRef !== null && record.expiredAt === null && record.releaseStartedAt === null
  );
}

/**
 * Read the builder's limits now and lift the record's key ceiling when they carry no
 * per-app budget, which is when the organisation holds a plan. A numeric budget, which is
 * also the answer when the plan cannot be read, changes nothing.
 */
async function reapplyBudgetForStanding(
  recordId: string,
  scope: BuildRecordScope,
): Promise<BudgetReapplication> {
  const record = await readRecord(recordId, scope);
  if (!holdsLiveKey(record)) return { record, action: 'unchanged' };
  const limits = await limitsFor({ userId: record.userId, workspaceId: scope.workspaceId });
  if (limits.perAppCreditBudget !== null) return { record, action: 'unchanged' };
  return { record, action: await liftKeyCeiling(record) };
}

/**
 * Lift the key ceiling of every live app of an organisation whose builder's limits carry no
 * per-app budget. Workspaces and records are read as the expiry pass reads them. A record
 * that cannot be read (it went away mid-pass) is counted as failed and the pass goes on.
 */
async function reapplyBudgetForOrganization(
  organizationId: string,
): Promise<OrganizationBudgetPass> {
  const workspaces = await withOrgServiceWriteContext(organizationId, (tx) =>
    workspaceRepository.listByOrganization(organizationId, tx),
  );
  const pass: OrganizationBudgetPass = { checked: 0, lifted: 0, failed: 0 };
  for (const { id: workspaceId } of workspaces) {
    const records = await withWorkspaceServiceContext(workspaceId, (tx) =>
      buildRecordRepository.listWithKeyRef(workspaceId, tx),
    );
    for (const { id } of records) {
      pass.checked += 1;
      try {
        const { action } = await reapplyBudgetForStanding(id, { workspaceId });
        if (action !== 'unchanged') pass[action] += 1;
      } catch (err) {
        pass.failed += 1;
        console.error(
          "[buildDirectlyExpiry] re-applying an app's budget failed; the next pass retries",
          {
            recordId: id,
            error: err instanceof Error ? err.name : String(err),
          },
        );
      }
    }
  }
  return pass;
}

/**
 * Read the builder's standing now and apply the rule for it to one record: a paying builder
 * or a member has the expiry lifted; a free one has an expiry still ahead moved to a full
 * lifetime from now when that is later; a standing that cannot be read changes nothing and
 * is reported, so that no caller takes an app down on it. Where the expiry is lifted and the
 * same limits answer carries no per-app budget, the key's ceiling is lifted too; never on a
 * record left due for release.
 */
async function reapplyExpiryForStanding(
  recordId: string,
  scope: BuildRecordScope,
  now: Date = new Date(),
): Promise<ExpiryReapplication> {
  const record = await readRecord(recordId, scope);
  const unchanged = { record, action: 'unchanged', standingUnreadable: false } as const;
  if (record.expiresAt === null || record.expiredAt !== null) return unchanged;
  if (record.releaseStartedAt !== null) return unchanged;

  const limits = await limitsFor({ userId: record.userId, workspaceId: scope.workspaceId });
  if (limits.standingUnreadable) return { ...unchanged, standingUnreadable: true };
  if (!limits.inScope || limits.lifetimeMs === null) {
    const lifted = await releaseExpiry(recordId, scope);
    // The budget rule, from the same answer: no per-app budget means the key's ceiling goes.
    // Only an out-of-scope standing can carry none, so this is the one branch that asks. The
    // write may have lost to the sweep's mark; a record being released keeps its ceiling.
    if (limits.perAppCreditBudget === null && holdsLiveKey(lifted.record)) {
      await liftKeyCeiling(lifted.record);
    }
    return {
      record: lifted.record,
      action: lifted.released ? 'released' : 'unchanged',
      standingUnreadable: false,
    };
  }

  // In scope, so the limits carry a budget. Past its expiry the record is the sweep's.
  if (record.expiresAt <= now) return unchanged;
  const fullLifetime = new Date(now.getTime() + limits.lifetimeMs);
  if (fullLifetime <= record.expiresAt) return unchanged;
  const extended = await buildRecordService.recordExpiry(recordId, fullLifetime, scope);
  return {
    record: extended.record,
    action: extended.moved ? 'extended' : 'unchanged',
    standingUnreadable: false,
  };
}

/**
 * Re-apply the rule to every live app of an organisation that carries an expiry. The
 * workspaces are listed under the organisation's context and each one's records are read in
 * that workspace's own, because an unbound read of the build records answers no rows.
 */
async function reapplyExpiryForOrganization(
  organizationId: string,
  now: Date = new Date(),
): Promise<OrganizationExpiryPass> {
  const workspaces = await withOrgServiceWriteContext(organizationId, (tx) =>
    workspaceRepository.listByOrganization(organizationId, tx),
  );
  const pass: OrganizationExpiryPass = { checked: 0, released: 0, extended: 0 };
  for (const { id: workspaceId } of workspaces) {
    const records = await withWorkspaceServiceContext(workspaceId, (tx) =>
      buildRecordRepository.listExpiring(workspaceId, tx),
    );
    for (const { id } of records) {
      const { action } = await reapplyExpiryForStanding(id, { workspaceId }, now);
      pass.checked += 1;
      if (action !== 'unchanged') pass[action] += 1;
    }
  }
  return pass;
}

export const buildDirectlyExpiryService = {
  releaseExpiry,
  reapplyExpiryForStanding,
  reapplyExpiryForOrganization,
  reapplyBudgetForStanding,
  reapplyBudgetForOrganization,
};
