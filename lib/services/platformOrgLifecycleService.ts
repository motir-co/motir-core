import 'server-only';

import type { PlatformOrganizationDetailDTO } from '@/lib/dto/platform';
import { toPlatformOrganizationDetailDTO } from '@/lib/mappers/platformMappers';
import { requirePlatformStaff, type PlatformPrincipal } from '@/lib/platform/auth';
import {
  PlatformOrganizationNotFoundError,
  PlatformOrganizationSuspensionStateError,
} from '@/lib/platform/errors';
import { platformOrganizationRepository } from '@/lib/repositories/platformOrganizationRepository';
import { assertReasonSatisfied } from '@/lib/services/platformAuditService';
import { fleetStopService, type FleetStopResult } from '@/lib/services/fleetStopService';
import { withPlatformRead, withPlatformWrite } from '@/lib/platform/context';
import { revokeSelfServeKeysForOrg } from '@/lib/gateway/selfServeKeyClient';
import { GATEWAY_RUN_KEY_TIMEOUT_MS } from '@/lib/gateway/runKeyClient';

/**
 * ORGANIZATION LIFECYCLE from the platform console — Story 10.3 · MOTIR-748,
 * the backend half of `design/platform-admin/design-notes.md` § AMENDMENT
 * 2026-10-03 — the ops toolkit, Panel 3 (Suspend · Reactivate · status card).
 *
 * Suspension is the NON-PAYMENT / ABUSE lever. Its whole effect lives in ONE
 * column, `organization.suspended_at`, read at request time by the access gate
 * every door already passes through (`organizationsService.resolveWorkspaceAccess`
 * for the cookie session, server actions and OAuth connections;
 * `apiTokensService.verify` for PATs, `motir login` device credentials and run
 * tokens). Nothing is deleted, nothing about a membership or a token changes, so
 * a reactivation restores every door on the next request with nothing to rebuild.
 *
 * ⚠️ BOTH WRITES ARE `superadmin`, asserted HERE as well as in the server action
 * (ADR §2: "the layout protects the PAGES; the service check protects against a
 * future route handler, server action or job that reaches the platform tier
 * without passing through a layout"). §7 puts every per-org write at that degree.
 *
 * ⚠️ THE REASON IS ASSERTED BEFORE THE TRANSACTION OPENS. `withPlatformRead`
 * appends the audit row as its FIRST statement, so a reason checked afterwards
 * would be checked after the row it belongs on — a blank reason must leave no
 * row at all (`platformBillingClassificationService.setInternalBilling`'s rule).
 * The typed-slug confirmation the design adds on Suspend is a UI-only guard; the
 * reason is the server-side one.
 *
 * ⚠️ THE ROW IS LOCKED AND RE-READ. Suspending a suspended org (or reactivating an
 * active one) is a REFUSAL thrown inside the transaction, which rolls the audit
 * row back: two operators racing produce one change and one refusal, never two
 * audit rows describing one change.
 *
 * ⚠️ PLATFORM STAFF KEEP THEIR ACCESS. The console reads organizations through
 * `withPlatformRead` (the `app.platform_staff` arms), never through the tenant
 * access gate, so a suspended org stays fully visible and operable here — that
 * is how it gets reactivated.
 */

/** What the gateway's org-wide revoke did: how many live self-serve keys it
 *  disabled. Zero is a normal answer — the revoke is idempotent. */
export interface SelfServeKeyRevokeResult {
  revoked: number;
}

/** What a suspend returns: the organization as the console renders it, plus what
 *  stopping its CI fleet did (design `ops.suspend.c2` — "running ones are
 *  stopped") and what revoking its self-serve API keys did. `fleetStop` is null
 *  when the stop itself could not run; `selfServeKeyRevoke` is null when the
 *  gateway's revoke failed. Both are best-effort AFTER the suspension committed
 *  and never undo it. */
export interface PlatformOrganizationSuspendResultDTO {
  organization: PlatformOrganizationDetailDTO;
  fleetStop: FleetStopResult | null;
  selfServeKeyRevoke: SelfServeKeyRevokeResult | null;
}

/** The reason the service writes on the retry's audit row — the control has no field. */
const KEY_REVOKE_RETRY_REASON =
  'Retried revoking the suspended organization’s self-serve API keys after the first attempt failed.';

/** The gateway's own timeout plus headroom: the retry holds the audit chain lock
 *  across one gateway call, as the credit write does across one motir-ai call. */
const KEY_REVOKE_TX_TIMEOUT_MS = GATEWAY_RUN_KEY_TIMEOUT_MS + 5_000;

/** The org-wide revoke, never throwing: `null` is the failure, logged with the org. */
async function revokeOrgKeys(
  organizationId: string,
  what: string,
): Promise<SelfServeKeyRevokeResult | null> {
  try {
    const { revoked } = await revokeSelfServeKeysForOrg(organizationId);
    return { revoked };
  } catch (err) {
    console.error(`[platformOrgLifecycleService] ${what}`, {
      organizationId,
      detail: err instanceof Error ? err.message.slice(0, 300) : 'unknown',
    });
    return null;
  }
}

export const platformOrgLifecycleService = {
  /**
   * Suspend an organization. Audited `org.suspend`, reason required.
   *
   * After the suspension COMMITS, the org's CI fleet is stopped through the same
   * `fleetStopService.stopOrganization` the zero-credit stop uses, with the
   * `admin_stop` reason it reserves for a platform halt. That is outside the
   * transaction on purpose: it calls GitHub and the container provider, and a
   * provider outage must not prevent the suspension — the gate already refuses
   * every member and every token, including a running agent's run token.
   */
  async suspend(
    principal: PlatformPrincipal,
    organizationId: string,
    reason: string,
  ): Promise<PlatformOrganizationSuspendResultDTO> {
    await requirePlatformStaff('superadmin');
    const entry = {
      action: 'org.suspend' as const,
      targetKind: 'organization' as const,
      targetId: organizationId,
      organizationId,
      reason,
    };
    assertReasonSatisfied(entry);

    const row = await withPlatformRead(principal, entry, async (tx) => {
      const locked = await platformOrganizationRepository.lockOrganization(organizationId, tx);
      if (!locked) throw new PlatformOrganizationNotFoundError(organizationId);
      if (locked.suspendedAt) throw new PlatformOrganizationSuspensionStateError(true);
      return platformOrganizationRepository.setSuspended(
        organizationId,
        { suspendedAt: new Date(), reason: reason.trim(), suspendedByUserId: principal.userId },
        tx,
      );
    });

    let fleetStop: FleetStopResult | null = null;
    try {
      fleetStop = await fleetStopService.stopOrganization(organizationId, 'admin_stop');
    } catch (err) {
      console.error(
        '[platformOrgLifecycleService] the suspended organization’s fleet stop failed',
        {
          organizationId,
          detail: err instanceof Error ? err.message.slice(0, 300) : 'unknown',
        },
      );
    }

    // The gateway holds the keys, so the suspension's gate alone does not stop one:
    // revoke them all, once, after the commit. A failure leaves the suspension and
    // the fleet stop as they are and is retried from the tenant page.
    const selfServeKeyRevoke = await revokeOrgKeys(
      organizationId,
      'the suspended organization’s self-serve key revoke failed',
    );

    return { organization: toPlatformOrganizationDetailDTO(row), fleetStop, selfServeKeyRevoke };
  },

  /**
   * Retry the org-wide self-serve key revoke for an organization that is already
   * suspended. Audited `org.selfserve_keys_revoke` (reason supplied here), one row
   * per call, written AFTER the gateway answers so its metadata carries the outcome.
   *
   * The organization is read first, inside the same audited transaction, so an
   * unknown id throws `PlatformOrganizationNotFoundError` before any gateway call
   * and leaves no row. A gateway failure is the result `null`, never a throw: the
   * failure is recorded on the row and the operator is told to try again.
   */
  async retrySelfServeKeyRevoke(
    principal: PlatformPrincipal,
    organizationId: string,
  ): Promise<SelfServeKeyRevokeResult | null> {
    await requirePlatformStaff('superadmin');
    return withPlatformWrite(
      principal,
      async (tx, record) => {
        const org = await platformOrganizationRepository.findOrganizationById(organizationId, tx);
        if (!org) throw new PlatformOrganizationNotFoundError(organizationId);
        const result = await revokeOrgKeys(
          organizationId,
          'the self-serve key revoke retry failed',
        );
        await record({
          action: 'org.selfserve_keys_revoke',
          targetKind: 'organization',
          targetId: organizationId,
          targetLabel: org.name,
          organizationId,
          reason: KEY_REVOKE_RETRY_REASON,
          metadata: result
            ? { outcome: 'revoked', revoked: result.revoked }
            : { outcome: 'failed' },
        });
        return result;
      },
      { timeoutMs: KEY_REVOKE_TX_TIMEOUT_MS },
    );
  },

  /**
   * Reactivate a suspended organization. Audited `org.reactivate`, reason
   * required. Its members are admitted on their next request; kill-switches
   * (MOTIR-750) keep whatever state they had — reactivating touches only the
   * suspension columns.
   */
  async reactivate(
    principal: PlatformPrincipal,
    organizationId: string,
    reason: string,
  ): Promise<PlatformOrganizationDetailDTO> {
    await requirePlatformStaff('superadmin');
    const entry = {
      action: 'org.reactivate' as const,
      targetKind: 'organization' as const,
      targetId: organizationId,
      organizationId,
      reason,
    };
    assertReasonSatisfied(entry);

    const row = await withPlatformRead(principal, entry, async (tx) => {
      const locked = await platformOrganizationRepository.lockOrganization(organizationId, tx);
      if (!locked) throw new PlatformOrganizationNotFoundError(organizationId);
      if (!locked.suspendedAt) throw new PlatformOrganizationSuspensionStateError(false);
      return platformOrganizationRepository.clearSuspended(organizationId, tx);
    });

    return toPlatformOrganizationDetailDTO(row);
  },
};
