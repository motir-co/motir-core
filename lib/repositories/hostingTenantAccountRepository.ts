import { randomUUID } from 'node:crypto';
import type { HostingTenantAccount, Prisma } from '@/generated/prisma/client';
import { dbRead } from '@/lib/db';
import {
  TENANT_ACCOUNT_BRING_UP_STATES,
  type HostingTenantAccountState,
} from '@/lib/ciFleet/hostingTenantAccounts';

// An organisation's AWS hosting account record (Story MOTIR-9792 · MOTIR-9939):
// one row per organisation — the account id once known, the state, the
// consecutive refusals and the OU. Never a `fleet_shard` row. Platform-only — the
// caller holds a `withSystemContext` transaction.

/** No removal of the account's network is being asked for at `now`. */
const noNetworkRemovalAt = (now: Date) => ({
  OR: [{ networkRemovalUntil: null }, { networkRemovalUntil: { lte: now } }],
});

export const hostingTenantAccountRepository = {
  async findById(id: string, tx: Prisma.TransactionClient): Promise<HostingTenantAccount | null> {
    return tx.hostingTenantAccount.findUnique({ where: { id } });
  },

  async findByOrganizationId(
    organizationId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount | null> {
    const client = tx ?? dbRead;
    return client.hostingTenantAccount.findUnique({ where: { organizationId } });
  },

  /** The organisation's row — created in `requested` when there is none, else
   *  returned unchanged. One statement, `INSERT … ON CONFLICT` on the unique
   *  organisation: two callers at once leave ONE row, the loser's insert becoming
   *  a no-op update of the winner's. Raw SQL because Prisma's `upsert` is a
   *  select-then-insert here and loses that race with a unique violation. */
  async ensureRequestedInTx(
    organizationId: string,
    region: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount> {
    const rows = await tx.$queryRaw<HostingTenantAccount[]>`
      INSERT INTO "hosting_tenant_account"
        ("id", "organization_id", "state", "region", "created_at", "updated_at")
      VALUES (${randomUUID()}, ${organizationId}, 'requested', ${region}, NOW(), NOW())
      ON CONFLICT ("organization_id")
      DO UPDATE SET "organization_id" = EXCLUDED."organization_id"
      RETURNING "id", "organization_id" AS "organizationId", "aws_account_id" AS "awsAccountId",
        "state", "refused_count" AS "refusedCount", "last_refused_at" AS "lastRefusedAt",
        "ou_id" AS "ouId", "quotas_checked_at" AS "quotasCheckedAt", "region",
        "network_idle_since" AS "networkIdleSince", "network_removal_until" AS "networkRemovalUntil",
        "network_missing_since" AS "networkMissingSince", "network_ready_at" AS "networkReadyAt",
        "handover_owner_email" AS "handoverOwnerEmail", "handover_github_owner" AS "handoverGithubOwner",
        "handover_started_by_user_id" AS "handoverStartedByUserId",
        "created_at" AS "createdAt", "updated_at" AS "updatedAt"`;
    return rows[0]!;
  },

  /** Every row still being brought up (`requested`, `creating`, `bootstrapping`,
   *  `refused`), oldest first — what the reconcile walks. An account in a
   *  takeover handover state is not unready, so it is never listed (MOTIR-12126). */
  async listUnreadyInTx(tx: Prisma.TransactionClient): Promise<HostingTenantAccount[]> {
    return tx.hostingTenantAccount.findMany({
      where: { state: { in: [...TENANT_ACCOUNT_BRING_UP_STATES] } },
      orderBy: { createdAt: 'asc' },
    });
  },

  /** Every row with its organisation's name, oldest first — what Fleet status
   *  lists (MOTIR-12014). */
  async listAllWithOrganizationInTx(
    tx: Prisma.TransactionClient,
  ): Promise<(HostingTenantAccount & { organization: { name: string } })[]> {
    return tx.hostingTenantAccount.findMany({
      include: { organization: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    });
  },

  /** Every `ready` row, oldest first — what the deploy-policy convergence walks
   *  (MOTIR-10005). */
  async listReadyInTx(tx: Prisma.TransactionClient): Promise<HostingTenantAccount[]> {
    return tx.hostingTenantAccount.findMany({
      where: { state: 'ready' },
      orderBy: { createdAt: 'asc' },
    });
  },

  /** Every `ready` row whose quota targets were last checked before `dueBefore`,
   *  or never, oldest check first — what the reconcile re-checks (MOTIR-12011). */
  async listReadyQuotaCheckDueInTx(
    dueBefore: Date,
    tx: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount[]> {
    return tx.hostingTenantAccount.findMany({
      where: {
        state: 'ready',
        OR: [{ quotasCheckedAt: null }, { quotasCheckedAt: { lt: dueBefore } }],
      },
      orderBy: [{ quotasCheckedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
    });
  },

  /** The organisation's network is about to be used (MOTIR-13738): its idle
   *  period starts over. Refused — false — while a removal of it is being asked
   *  for at `now`; the caller waits that out and asks again. One conditional
   *  statement, as {@link claimNetworkRemovalInTx} is, so of a use and a removal
   *  at once exactly one goes first. */
  async beginNetworkUseInTx(
    organizationId: string,
    now: Date,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.hostingTenantAccount.updateMany({
      where: { organizationId, ...noNetworkRemovalAt(now) },
      data: { networkIdleSince: null, networkRemovalUntil: null },
    });
    return count === 1;
  },

  /** The sweep saw nothing using a `ready` account's network at `at`: its idle
   *  period starts, unless it already runs. */
  async startNetworkIdleInTx(id: string, at: Date, tx: Prisma.TransactionClient): Promise<void> {
    await tx.hostingTenantAccount.updateMany({
      where: { id, state: 'ready', networkIdleSince: null },
      data: { networkIdleSince: at },
    });
  },

  /** The sweep saw the account's network in use: no idle period runs. */
  async endNetworkIdleInTx(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.hostingTenantAccount.updateMany({
      where: { id, networkIdleSince: { not: null } },
      data: { networkIdleSince: null },
    });
  },

  /** Take the right to ask AWS to delete the account's network until `until`:
   *  only a `ready` account, idle since `idleBefore` or earlier, whose removal
   *  nobody else is asking for. True when taken. The network counts as missing
   *  from here, before AWS is asked: a request that failed may still have landed
   *  (MOTIR-13742). */
  async claimNetworkRemovalInTx(
    id: string,
    claim: { now: Date; idleBefore: Date; until: Date },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.hostingTenantAccount.updateMany({
      where: {
        id,
        state: 'ready',
        networkIdleSince: { lte: claim.idleBefore },
        ...noNetworkRemovalAt(claim.now),
      },
      data: {
        networkRemovalUntil: claim.until,
        networkMissingSince: claim.now,
        networkReadyAt: null,
      },
    });
    return count === 1;
  },

  /** The sweep found at `at` that a `ready` account has no network, and nothing
   *  says since when: none was ever built, or it went before that was recorded
   *  (MOTIR-13775). Writes nothing once an ensure has recorded that the network
   *  stood, so a pass that read the account just before a deploy built it does
   *  not call it missing. */
  async markNetworkMissingInTx(id: string, at: Date, tx: Prisma.TransactionClient): Promise<void> {
    await tx.hostingTenantAccount.updateMany({
      where: { id, networkMissingSince: null, networkReadyAt: null },
      data: { networkMissingSince: at },
    });
  },

  /** The organisation's network stands at `at`: the end of the time it was
   *  missing (MOTIR-13742), and for an account not known to miss one, what
   *  {@link markNetworkMissingInTx} reads. Writes nothing once recorded. */
  async markNetworkReadyInTx(
    organizationId: string,
    at: Date,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostingTenantAccount.updateMany({
      where: { organizationId, networkReadyAt: null },
      data: { networkReadyAt: at },
    });
  },

  /** The delete has begun: give the claim taken until `until` back. */
  async releaseNetworkRemovalInTx(
    id: string,
    until: Date,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.hostingTenantAccount.updateMany({
      where: { id, networkRemovalUntil: until },
      data: { networkRemovalUntil: null },
    });
  },

  /** The row reached `ready` at `at`: its bootstrap has just checked the quota
   *  targets, so the next re-check is counted from then. Its network is missing
   *  until the first deploy or image push builds one (MOTIR-13775). */
  async markReadyInTx(
    organizationId: string,
    at: Date,
    tx: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount> {
    return tx.hostingTenantAccount.update({
      where: { organizationId },
      data: { state: 'ready', quotasCheckedAt: at, networkMissingSince: at },
    });
  },

  /** A `ready` row's quota targets were checked at `at`. */
  async recordQuotasCheckedInTx(
    organizationId: string,
    at: Date,
    tx: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount> {
    return tx.hostingTenantAccount.update({
      where: { organizationId },
      data: { quotasCheckedAt: at },
    });
  },

  async setStateInTx(
    organizationId: string,
    state: HostingTenantAccountState,
    tx: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount> {
    return tx.hostingTenantAccount.update({ where: { organizationId }, data: { state } });
  },

  /** The AWS account and the OU it sits under, once the account is found. */
  async recordAccountInTx(
    organizationId: string,
    awsAccountId: string,
    ouId: string,
    tx: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount> {
    return tx.hostingTenantAccount.update({
      where: { organizationId },
      data: { awsAccountId, ouId },
    });
  },

  /** One more `CreateAccount` refusal in a row, at `at`. */
  async recordRefusalInTx(
    organizationId: string,
    at: Date,
    tx: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount> {
    return tx.hostingTenantAccount.update({
      where: { organizationId },
      data: { refusedCount: { increment: 1 }, lastRefusedAt: at },
    });
  },

  /** The email address and GitHub owner the administrator names at takeover
   *  (MOTIR-12126) — kept so a restarted handover resumes with them. */
  async setHandoverOwnerInTx(
    organizationId: string,
    owner: { ownerEmail: string; githubOwner: string },
    tx: Prisma.TransactionClient,
  ): Promise<HostingTenantAccount> {
    return tx.hostingTenantAccount.update({
      where: { organizationId },
      data: { handoverOwnerEmail: owner.ownerEmail, handoverGithubOwner: owner.githubOwner },
    });
  },

  /** Start the takeover handover (MOTIR-12131): only a `ready` account moves to
   *  `handing_over`, with the owner the administrator named and who started it.
   *  One conditional statement, so two starts at once leave ONE handover; true
   *  when this call started it. */
  async startHandoverInTx(
    id: string,
    start: { ownerEmail: string; githubOwner: string; startedByUserId: string },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.hostingTenantAccount.updateMany({
      where: { id, state: 'ready' },
      data: {
        state: 'handing_over',
        handoverOwnerEmail: start.ownerEmail,
        handoverGithubOwner: start.githubOwner,
        handoverStartedByUserId: start.startedByUserId,
      },
    });
    return count === 1;
  },

  /** Move the account to `to` only while it is in one of `from`; true when it
   *  moved (MOTIR-12131). */
  async setStateIfInTx(
    id: string,
    from: readonly HostingTenantAccountState[],
    to: HostingTenantAccountState,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.hostingTenantAccount.updateMany({
      where: { id, state: { in: [...from] } },
      data: { state: to },
    });
    return count === 1;
  },

  /** The account exists: no refusal is outstanding. */
  async clearRefusalsInTx(organizationId: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.hostingTenantAccount.updateMany({
      where: { organizationId, refusedCount: { gt: 0 } },
      data: { refusedCount: 0 },
    });
  },
};
