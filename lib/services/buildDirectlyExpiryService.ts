import { withOrgServiceWriteContext } from '@/lib/organizations/context';
import { InvalidBuildRecordError } from '@/lib/buildDirectly/errors';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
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
 * Read the builder's standing now and apply the rule for it to one record: a paying builder
 * or a member has the expiry lifted; a free one has an expiry still ahead moved to a full
 * lifetime from now when that is later; a standing that cannot be read changes nothing and
 * is reported, so that no caller takes an app down on it.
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
    return {
      record: lifted.record,
      action: lifted.released ? 'released' : 'unchanged',
      standingUnreadable: false,
    };
  }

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
};
