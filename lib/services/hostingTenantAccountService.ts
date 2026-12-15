import { randomUUID } from 'node:crypto';
import type { HostingTenantAccount } from '@/generated/prisma/client';
import { FleetShardAccountRefusedError } from '@/lib/ciFleet/errors';
import { TenantAccountRefusedError } from '@/lib/ciFleet/headroomErrors';
import {
  isTenantAccountHandoverState,
  TENANT_ACCOUNT_REGION,
  type HostingTenantAccountState,
} from '@/lib/ciFleet/hostingTenantAccounts';
import { refusalBackoffMs } from '@/lib/ciFleet/poolGrowthPolicy';
import {
  alertFleetShardHeadroom,
  type FleetHeadroomAlert,
} from '@/lib/monitoring/fleetShardHeadroomAlert';
import { fleetGrowthPassLeaseRepository } from '@/lib/repositories/fleetGrowthPassLeaseRepository';
import { hostingTenantAccountRepository } from '@/lib/repositories/hostingTenantAccountRepository';
import {
  bootstrapTenantAccount,
  convergeTenantDeployPolicy,
  ensureTenantQuotaRaises,
  type TenantDeployPolicyConvergence,
  type TenantQuotaRaises,
} from '@/lib/services/hostingTenantAccountBootstrapService';
import { createOrFindTenantAccount } from '@/lib/services/hostingTenantAccountProvisioningService';
import { withSystemContext } from '@/lib/workspaces/context';

// AN ORGANISATION'S TENANT AWS ACCOUNT, ASKED FOR AND WALKED TO READY (Story
// MOTIR-9792 · MOTIR-9942).
//
// `ensureForOrganization` is what the AWS adapter calls before a deploy: it makes
// sure the organisation has a `hosting_tenant_account` row (one, ever) and
// answers where it stands, without calling AWS. Not ready is an answer, not an
// error — the caller waits.
//
// `runReconcile` is the per-minute pass that does the AWS work, holding its own
// lease. For each row not yet `ready` it walks the steps the stored state names:
//
//   requested / refused ─(clear of backoff)→ creating ─(create or find the
//   account)→ bootstrapping ─(deploy role, tag, quota raises)→ ready
//
// A state is written only AFTER the step before it succeeded, and both AWS steps
// look before they act, so a pass cut off anywhere is finished by the next: a
// replayed `creating` finds the account by its derived name, a replayed
// `bootstrapping` finds the role, tag and raises in place.
//
// AWS refusing `CreateAccount` is recorded on the row (count and time), alerted
// once per organisation, and not tried again until `refusalBackoffMs` of the
// consecutive refusals has passed — read from the row, so a restart changes
// nothing. Any other failure leaves the state as it was for the next minute.
// One organisation's failure never stops the rest. Nothing here touches the
// fleet's tables, and the summary and logs carry outcome and error names only.
//
// A `ready` row never walks again, so the same pass also RE-CHECKS each ready
// account's quota targets once `TENANT_QUOTA_RECHECK_MS` has passed since they
// were last checked (MOTIR-12011): the member role is assumed and each quota is
// brought to target or a raise — filed when it is below target with none open —
// and nothing else of the bootstrap runs. The bootstrap's own check counts as
// the first; a row that was ready before the column existed is due at once.

const LOG = '[hostingTenantAccount]';
const LEASE_ID = 'hosting-tenant-account-reconcile';
/** Longer than any pass; a crashed run's lease expires after it. */
const LEASE_MS = 10 * 60_000;
/** How long a `ready` account's quota targets stand before the reconcile checks
 *  them again. A raise takes AWS hours to days to decide, so an hourly read
 *  catches a skipped one long before anything is deployed at scale, at two
 *  Service Quotas reads per account an hour. */
export const TENANT_QUOTA_RECHECK_MS = 60 * 60_000;

/** Where an organisation's tenant account stands, for a caller about to deploy. */
export interface TenantAccountAnswer {
  state: HostingTenantAccountState;
  /** True only once the account is bootstrapped. */
  ready: boolean;
  /** The AWS account id, once it is known. */
  accountId: string | null;
}

/** What one organisation's turn of the reconcile did. */
export type TenantAccountOutcome =
  /** The row reached `ready` this pass. */
  | 'ready'
  /** The row was already `ready`. */
  | 'already_ready'
  /** Inside the backoff of an earlier refusal; nothing was called. */
  | 'backing_off'
  /** AWS refused `CreateAccount`; recorded and alerted. */
  | 'refused'
  /** The organisation has no row; nothing to do. */
  | 'not_requested'
  /** The account is being handed over to the organisation, or has left Motir
   *  (MOTIR-9800); the bring-up never touches it again. */
  | 'in_handover'
  /** A step failed; the state stays for the next pass. */
  | 'failed';

export interface TenantOrgReconcile {
  organizationId: string;
  outcome: TenantAccountOutcome;
}

/** What re-checking one `ready` account's quota targets did (MOTIR-12011). */
export type TenantQuotaCheckOutcome =
  /** Every quota was at target; nothing was filed. */
  | 'at_target'
  /** At least one raise was filed this pass. */
  | 'raise_filed'
  /** Nothing was filed, and at least one quota waits on a raise already open. */
  | 'raise_pending'
  /** Nothing was filed or open, and at least one quota is below target because AWS
   *  already decided a raise to it (a partial grant or a refusal); an operator
   *  chooses to ask again (MOTIR-12799). */
  | 'decided_below_target'
  /** A step failed; the check is due again next pass. */
  | 'failed';

export interface TenantQuotaCheck {
  organizationId: string;
  outcome: TenantQuotaCheckOutcome;
}

export interface TenantReconcileSummary {
  /** False when another run held the pass. */
  ran: boolean;
  organizations: TenantOrgReconcile[];
  /** The `ready` accounts whose quota targets were due a re-check. */
  quotaChecks: TenantQuotaCheck[];
  /** Organisations whose turn or quota check failed. */
  failures: number;
}

export interface TenantReconcileDeps {
  now?: () => Date;
  alert?: (alert: FleetHeadroomAlert) => void;
  /** Create or find the AWS account; the default reaches AWS. */
  create?: (organizationId: string) => Promise<{ accountId: string }>;
  /** Bootstrap the account; the default reaches AWS. */
  bootstrap?: (organizationId: string) => Promise<unknown>;
  /** Re-check a ready account's quota targets; the default reaches AWS. */
  checkQuotas?: (organizationId: string) => Promise<TenantQuotaRaises>;
}

/** What converging one organisation's deploy-role policy did (MOTIR-10005). */
export type DeployPolicyOutcome =
  /** The live policy differed and was rewritten. */
  | 'changed'
  /** The live policy already matched; nothing was written. */
  | 'unchanged'
  /** The organisation has no `ready` tenant account; nothing was called. */
  | 'not_ready'
  /** A step failed; the policy is as it was. */
  | 'failed';

export interface DeployPolicyConvergence {
  organizationId: string;
  outcome: DeployPolicyOutcome;
}

export interface DeployPolicyConvergeSummary {
  organizations: DeployPolicyConvergence[];
  changed: number;
  unchanged: number;
  failures: number;
}

export interface DeployPolicyConvergeDeps {
  /** Converge one account; the default reaches AWS. */
  converge?: (organizationId: string) => Promise<TenantDeployPolicyConvergence>;
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'UnknownError';
}

function answerOf(row: HostingTenantAccount): TenantAccountAnswer {
  const state = row.state as HostingTenantAccountState;
  return { state, ready: state === 'ready', accountId: row.awsAccountId };
}

/** Is the row clear of its refusal backoff at `now`? */
function clearOfBackoff(row: HostingTenantAccount, now: Date): boolean {
  if (row.refusedCount === 0 || !row.lastRefusedAt) return true;
  return now.getTime() - row.lastRefusedAt.getTime() >= refusalBackoffMs(row.refusedCount);
}

const setState = (organizationId: string, state: HostingTenantAccountState) =>
  withSystemContext((tx) => hostingTenantAccountRepository.setStateInTx(organizationId, state, tx));

/** Walk one row from its stored state as far as it goes this pass. Throws for a
 *  failure other than a refusal, leaving the state where it was. */
async function walk(
  row: HostingTenantAccount,
  now: Date,
  deps: Required<TenantReconcileDeps>,
): Promise<TenantAccountOutcome> {
  const { organizationId } = row;
  let state = row.state as HostingTenantAccountState;
  if (state === 'ready') return 'already_ready';
  // A handover owns the row from here on: walking it would re-bootstrap an
  // account that is leaving, so the bring-up stops before any write or call.
  if (isTenantAccountHandoverState(state)) return 'in_handover';

  if (state === 'requested' || state === 'refused') {
    if (!clearOfBackoff(row, now)) return 'backing_off';
    await setState(organizationId, 'creating');
    state = 'creating';
  }

  if (state === 'creating') {
    try {
      await deps.create(organizationId);
    } catch (err) {
      if (!(err instanceof FleetShardAccountRefusedError)) throw err;
      const refused = await withSystemContext(async (tx) => {
        const recorded = await hostingTenantAccountRepository.recordRefusalInTx(
          organizationId,
          now,
          tx,
        );
        await hostingTenantAccountRepository.setStateInTx(organizationId, 'refused', tx);
        return recorded;
      });
      deps.alert(
        new TenantAccountRefusedError(
          organizationId,
          err.accountName,
          err.reason,
          refused.refusedCount,
        ),
      );
      return 'refused';
    }
    await withSystemContext(async (tx) => {
      await hostingTenantAccountRepository.clearRefusalsInTx(organizationId, tx);
      await hostingTenantAccountRepository.setStateInTx(organizationId, 'bootstrapping', tx);
    });
    state = 'bootstrapping';
  }

  if (state === 'bootstrapping') {
    await deps.bootstrap(organizationId);
    await withSystemContext((tx) =>
      hostingTenantAccountRepository.markReadyInTx(organizationId, now, tx),
    );
  }
  return 'ready';
}

/** Run `fn` holding the reconcile's lease, or answer null when another run holds it. */
async function withReconcileLease<T>(now: Date, fn: () => Promise<T>): Promise<T | null> {
  const holder = randomUUID();
  const taken = await withSystemContext((tx) =>
    fleetGrowthPassLeaseRepository.tryAcquireInTx(
      LEASE_ID,
      holder,
      now,
      new Date(now.getTime() + LEASE_MS),
      tx,
    ),
  );
  if (!taken) return null;
  try {
    return await fn();
  } finally {
    await withSystemContext((tx) =>
      fleetGrowthPassLeaseRepository.releaseInTx(LEASE_ID, holder, tx),
    );
  }
}

function resolveDeps(deps: TenantReconcileDeps): Required<TenantReconcileDeps> {
  return {
    now: deps.now ?? (() => new Date()),
    alert: deps.alert ?? alertFleetShardHeadroom,
    create: deps.create ?? ((organizationId) => createOrFindTenantAccount(organizationId)),
    bootstrap: deps.bootstrap ?? ((organizationId) => bootstrapTenantAccount(organizationId)),
    checkQuotas: deps.checkQuotas ?? ((organizationId) => ensureTenantQuotaRaises(organizationId)),
  };
}

function quotaCheckOutcomeOf(raises: TenantQuotaRaises): TenantQuotaCheckOutcome {
  if (raises.quotaRaisesFiled > 0) return 'raise_filed';
  if (raises.quotaRaisesPending > 0) return 'raise_pending';
  if (raises.quotaRaisesDecided > 0) return 'decided_below_target';
  return 'at_target';
}

/** Re-check one ready account's quota targets and record when. Never throws; a
 *  failure records nothing, so the check is due again next pass. */
async function checkQuotasOf(
  organizationId: string,
  now: Date,
  deps: Required<TenantReconcileDeps>,
): Promise<TenantQuotaCheck> {
  try {
    const outcome = quotaCheckOutcomeOf(await deps.checkQuotas(organizationId));
    await withSystemContext((tx) =>
      hostingTenantAccountRepository.recordQuotasCheckedInTx(organizationId, now, tx),
    );
    return { organizationId, outcome };
  } catch (err) {
    console.error(`${LOG} a ready tenant account's quota check failed`, {
      organizationId,
      error: errorName(err),
    });
    return { organizationId, outcome: 'failed' };
  }
}

/** Every ready account whose quota targets are due, checked in turn. */
async function checkDueQuotas(
  now: Date,
  deps: Required<TenantReconcileDeps>,
): Promise<TenantQuotaCheck[]> {
  const due = await withSystemContext((tx) =>
    hostingTenantAccountRepository.listReadyQuotaCheckDueInTx(
      new Date(now.getTime() - TENANT_QUOTA_RECHECK_MS),
      tx,
    ),
  );
  const checks: TenantQuotaCheck[] = [];
  for (const row of due) checks.push(await checkQuotasOf(row.organizationId, now, deps));
  return checks;
}

export const hostingTenantAccountService = {
  /** Make sure the organisation has its tenant account row, and say where it
   *  stands. No AWS call; never a second row; not ready is an answer. */
  async ensureForOrganization(organizationId: string): Promise<TenantAccountAnswer> {
    const row = await withSystemContext((tx) =>
      hostingTenantAccountRepository.ensureRequestedInTx(organizationId, TENANT_ACCOUNT_REGION, tx),
    );
    return answerOf(row);
  },

  /** Walk one organisation's row as far as it goes. Never throws. */
  async reconcileOrganization(
    organizationId: string,
    deps: TenantReconcileDeps = {},
  ): Promise<TenantOrgReconcile> {
    const resolved = resolveDeps(deps);
    try {
      const row = await withSystemContext((tx) =>
        hostingTenantAccountRepository.findByOrganizationId(organizationId, tx),
      );
      if (!row) return { organizationId, outcome: 'not_requested' };
      return { organizationId, outcome: await walk(row, resolved.now(), resolved) };
    } catch (err) {
      console.error(`${LOG} an organisation's tenant account step failed`, {
        organizationId,
        error: errorName(err),
      });
      return { organizationId, outcome: 'failed' };
    }
  },

  /** One pass over every row not yet ready, then every ready row whose quota
   *  targets are due a re-check, holding the lease. */
  async runReconcile(deps: TenantReconcileDeps = {}): Promise<TenantReconcileSummary> {
    const now = (deps.now ?? (() => new Date()))();
    const summary: TenantReconcileSummary = {
      ran: true,
      organizations: [],
      quotaChecks: [],
      failures: 0,
    };
    const ran = await withReconcileLease(now, async () => {
      const rows = await withSystemContext((tx) =>
        hostingTenantAccountRepository.listUnreadyInTx(tx),
      );
      for (const row of rows) {
        const outcome = await hostingTenantAccountService.reconcileOrganization(
          row.organizationId,
          { ...deps, now: () => now },
        );
        if (outcome.outcome === 'failed') summary.failures += 1;
        summary.organizations.push(outcome);
      }
      summary.quotaChecks = await checkDueQuotas(now, resolveDeps({ ...deps, now: () => now }));
      summary.failures += summary.quotaChecks.filter((c) => c.outcome === 'failed').length;
    });
    if (ran === null) return { ...summary, ran: false };
    return summary;
  },

  /** Converge one organisation's deploy-role policy, when its account is
   *  `ready`. Never throws; the outcome carries no credential. */
  async convergeDeployPolicy(
    organizationId: string,
    deps: DeployPolicyConvergeDeps = {},
  ): Promise<DeployPolicyConvergence> {
    const converge = deps.converge ?? ((id: string) => convergeTenantDeployPolicy(id));
    try {
      const row = await withSystemContext((tx) =>
        hostingTenantAccountRepository.findByOrganizationId(organizationId, tx),
      );
      if (row?.state !== 'ready') return { organizationId, outcome: 'not_ready' };
      const { policyChanged } = await converge(organizationId);
      return { organizationId, outcome: policyChanged ? 'changed' : 'unchanged' };
    } catch (err) {
      console.error(`${LOG} an organisation's deploy-policy convergence failed`, {
        organizationId,
        error: errorName(err),
      });
      return { organizationId, outcome: 'failed' };
    }
  },

  /** Converge every `ready` account's deploy-role policy, one organisation's
   *  failure never stopping the rest. On demand only — the operator command. */
  async convergeReadyAccounts(
    deps: DeployPolicyConvergeDeps = {},
  ): Promise<DeployPolicyConvergeSummary> {
    const rows = await withSystemContext((tx) => hostingTenantAccountRepository.listReadyInTx(tx));
    const summary: DeployPolicyConvergeSummary = {
      organizations: [],
      changed: 0,
      unchanged: 0,
      failures: 0,
    };
    for (const row of rows) {
      const result = await hostingTenantAccountService.convergeDeployPolicy(
        row.organizationId,
        deps,
      );
      summary.organizations.push(result);
      if (result.outcome === 'changed') summary.changed += 1;
      if (result.outcome === 'unchanged') summary.unchanged += 1;
      if (result.outcome === 'failed') summary.failures += 1;
    }
    return summary;
  },
};
