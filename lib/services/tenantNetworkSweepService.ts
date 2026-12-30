import { randomUUID } from 'node:crypto';
import {
  isDeleteFailed,
  isNetworkStackBusy,
  type TenantNetworkRemoval,
  type TenantNetworkStack,
} from '@motir/orchestrator';
import type { HostingTenantAccount } from '@/generated/prisma/client';
import { TENANT_NETWORK_IDLE_MS } from '@/lib/ciFleet/hostingTenantAccounts';
import { fleetGrowthPassLeaseRepository } from '@/lib/repositories/fleetGrowthPassLeaseRepository';
import { hostingTenantAccountRepository } from '@/lib/repositories/hostingTenantAccountRepository';
import { withSystemContext } from '@/lib/workspaces/context';

// THE IDLE TENANT NETWORK SWEEP (MOTIR-13738). A tenant account's shared network
// (`motir-network`: a NAT gateway, a load balancer, public addresses) is billed
// whether or not an app runs in it, and no app's teardown removes it. Every hour
// `runSweep` looks at each `ready` account and deletes the network of one that
// has held no release and no database for `TENANT_NETWORK_IDLE_MS`. The next
// deploy or image push builds it again. Registry stacks, their images and final
// database snapshots stay.
//
// WHAT IS IN USE is read from the account's own stacks
// (`createTenantNetworkRemoval`), not from Motir's rows: the stacks are what
// stands in the network, whatever a row says about them.
//
// THE IDLE PERIOD is `network_idle_since`: set the first time a pass sees nothing
// using the network, and cleared by a pass that sees something, or by any use in
// between — `beginUse`, which every ensure of the network calls — so an app that
// came and went between two passes starts the period over too.
//
// A DEPLOY AGAINST THE SWEEP. A pass deletes only while it holds a claim
// (`network_removal_until`), taken in one statement that needs the idle period to
// have run out; `beginUse` clears that period in one statement that needs no
// claim to be held. So either the use goes first, and the claim finds no idle
// period, or the claim does, and the use waits the seconds until the delete has
// begun — after which the stack runner waits for the delete and creates the
// network again. A claim is given back once the delete shows in the stack's
// status. When asking failed it is NOT given back, since the request may still
// have landed: it runs out by itself.
//
// AN ACCOUNT BEING HANDED OVER is never touched: only `ready` rows are read and
// claimed, and the handover's start calls `beginUse` before it leaves `ready`.
//
// The delete is not waited for (many minutes). The next pass finds the network
// gone, still going, or DELETE_FAILED: that is logged with the account and what
// AWS could not delete, and asked for again. One account's failure never stops
// the others. No transaction is open across an AWS call.

const LOG = '[tenantNetworkSweep]';
const PASS_LEASE_ID = 'hosting-tenant-network-sweep';
/** Longer than any pass; a crashed run's lease expires after it. */
const PASS_LEASE_MS = 30 * 60_000;
/** How long one claim on an account's network lasts — far longer than asking for
 *  a delete takes, and the longest a deploy waits when a pass died holding it. */
export const NETWORK_REMOVAL_CLAIM_MS = 5 * 60_000;
/** How often a deploy looks whether the claim it waits for is gone. */
const CLAIM_POLL_MS = 2_000;

/** What one account's turn of the sweep did. */
export type TenantNetworkOutcome =
  /** Something uses the network; no idle period runs. */
  | 'in_use'
  /** The account has no network; nothing to remove. It is recorded as missing
   *  (MOTIR-13775). */
  | 'no_network'
  /** Nothing uses it, for less than the idle period. */
  | 'idle'
  /** The delete was asked for this pass, and has begun. */
  | 'removal_requested'
  /** CloudFormation is still working on the network stack: an earlier delete, or
   *  a create or update. */
  | 'busy'
  /** Used, claimed or handed over since the pass read it; left alone. */
  | 'skipped'
  /** A step failed; the next pass tries again. */
  | 'failed';

export interface TenantNetworkSweepAccount {
  organizationId: string;
  outcome: TenantNetworkOutcome;
}

export interface TenantNetworkSweepSummary {
  /** False when another run held the pass. */
  ran: boolean;
  accounts: TenantNetworkSweepAccount[];
  failures: number;
}

export interface TenantNetworkSweepDeps {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** What reads and deletes a tenant account's network; the default reaches AWS. */
  aws?: () => Promise<TenantNetworkRemoval>;
}

type ResolvedDeps = Required<TenantNetworkSweepDeps>;

function resolveDeps(deps: TenantNetworkSweepDeps): ResolvedDeps {
  return {
    now: deps.now ?? (() => new Date()),
    sleep: deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    aws:
      deps.aws ??
      (async () =>
        (await import('@/lib/orchestrator/awsHosting')).createConfiguredTenantNetworkRemoval()),
  };
}

/** The failure's name and code — never its message, which may quote AWS. */
function failureFacts(err: unknown): { error: string; code: string | null } {
  const facts = err as { awsCode?: unknown; code?: unknown } | null;
  const code = [facts?.awsCode, facts?.code].find((c) => typeof c === 'string');
  return {
    error: err instanceof Error ? err.name : 'UnknownError',
    code: (code as string | undefined) ?? null,
  };
}

/** Say that an account's network could not be deleted, and what is left of it. */
function logDeleteFailed(row: HostingTenantAccount, network: TenantNetworkStack): void {
  console.error(`${LOG} a tenant account's idle network could not be deleted; trying again`, {
    organizationId: row.organizationId,
    awsAccountId: row.awsAccountId,
    status: network.status,
    leftBehind: network.leftBehind,
  });
}

/** One account's turn. Throws for a failed step. */
async function sweepAccount(
  row: HostingTenantAccount,
  awsAccountId: string,
  aws: TenantNetworkRemoval,
  deps: ResolvedDeps,
): Promise<TenantNetworkOutcome> {
  const readAt = deps.now();
  const { usedBy, network } = await aws.read(awsAccountId);
  if (usedBy.length > 0) {
    await withSystemContext((tx) => hostingTenantAccountRepository.endNetworkIdleInTx(row.id, tx));
    return 'in_use';
  }
  if (!network) {
    // What starts before a deploy or a push builds one fails for want of it.
    await withSystemContext((tx) =>
      hostingTenantAccountRepository.markNetworkMissingInTx(row.id, readAt, tx),
    );
    return 'no_network';
  }
  if (isNetworkStackBusy(network)) return 'busy';
  if (isDeleteFailed(network.status)) logDeleteFailed(row, network);

  const now = deps.now();
  const idleBefore = new Date(now.getTime() - TENANT_NETWORK_IDLE_MS);
  await withSystemContext((tx) =>
    hostingTenantAccountRepository.startNetworkIdleInTx(row.id, now, tx),
  );
  if (!row.networkIdleSince || row.networkIdleSince > idleBefore) return 'idle';

  const until = new Date(now.getTime() + NETWORK_REMOVAL_CLAIM_MS);
  const claimed = await withSystemContext((tx) =>
    hostingTenantAccountRepository.claimNetworkRemovalInTx(row.id, { now, idleBefore, until }, tx),
  );
  if (!claimed) return 'skipped';
  const after = await aws.requestDelete(awsAccountId);
  await withSystemContext((tx) =>
    hostingTenantAccountRepository.releaseNetworkRemovalInTx(row.id, until, tx),
  );
  // eslint-disable-next-line no-console -- a removal of a tenant's resources is worth a line; ids only
  console.info(`${LOG} an idle tenant account's network is being deleted`, {
    organizationId: row.organizationId,
    awsAccountId,
    idleSince: row.networkIdleSince.toISOString(),
  });
  if (after && isDeleteFailed(after.status)) {
    logDeleteFailed(row, after);
    return 'failed';
  }
  return 'removal_requested';
}

export const tenantNetworkSweepService = {
  /**
   * The organisation's network is about to be used: its idle period starts over.
   * Returns once no removal is being asked for — at once, but for the seconds a
   * pass takes to ask. An organisation with no account has nothing to wait for.
   * No AWS call.
   */
  async beginUse(organizationId: string, deps: TenantNetworkSweepDeps = {}): Promise<void> {
    const { now, sleep } = resolveDeps(deps);
    for (;;) {
      const begun = await withSystemContext(async (tx) => {
        const row = await hostingTenantAccountRepository.findByOrganizationId(organizationId, tx);
        // No idle period runs, so no removal can be claimed for a whole one: the
        // every-minute reads of a live app write nothing.
        if (!row || (!row.networkIdleSince && !row.networkRemovalUntil)) return true;
        return hostingTenantAccountRepository.beginNetworkUseInTx(organizationId, now(), tx);
      });
      if (begun) return;
      await sleep(CLAIM_POLL_MS);
    }
  },

  /** The organisation's network has just been ensured: whatever failed for want
   *  of it works again from now (MOTIR-13742). No AWS call. */
  async networkReady(
    organizationId: string,
    deps: Pick<TenantNetworkSweepDeps, 'now'> = {},
  ): Promise<void> {
    const { now } = resolveDeps(deps);
    await withSystemContext((tx) =>
      hostingTenantAccountRepository.markNetworkReadyInTx(organizationId, now(), tx),
    );
  },

  /** One pass over every `ready` account, holding the pass's lease. */
  async runSweep(input: TenantNetworkSweepDeps = {}): Promise<TenantNetworkSweepSummary> {
    const deps = resolveDeps(input);
    const summary: TenantNetworkSweepSummary = { ran: true, accounts: [], failures: 0 };
    const holder = randomUUID();
    const startedAt = deps.now();
    const taken = await withSystemContext((tx) =>
      fleetGrowthPassLeaseRepository.tryAcquireInTx(
        PASS_LEASE_ID,
        holder,
        startedAt,
        new Date(startedAt.getTime() + PASS_LEASE_MS),
        tx,
      ),
    );
    if (!taken) return { ...summary, ran: false };
    try {
      const rows = await withSystemContext((tx) =>
        hostingTenantAccountRepository.listReadyInTx(tx),
      );
      let aws: TenantNetworkRemoval | null = null;
      for (const row of rows) {
        const { organizationId, awsAccountId } = row;
        if (!awsAccountId) continue;
        let outcome: TenantNetworkOutcome;
        try {
          aws ??= await deps.aws();
          outcome = await sweepAccount(row, awsAccountId, aws, deps);
        } catch (err) {
          console.error(`${LOG} a tenant account's network could not be swept`, {
            organizationId,
            awsAccountId,
            ...failureFacts(err),
          });
          outcome = 'failed';
        }
        if (outcome === 'failed') summary.failures += 1;
        summary.accounts.push({ organizationId, outcome });
      }
    } finally {
      await withSystemContext((tx) =>
        fleetGrowthPassLeaseRepository.releaseInTx(PASS_LEASE_ID, holder, tx),
      );
    }
    return summary;
  },
};
