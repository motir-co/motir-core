import type { FleetQuotaRequest, FleetQuotaRequestStatus, Prisma } from '@/generated/prisma/client';
import { DEFAULT_FLEET_QUOTA_CODE } from '@/lib/ciFleet/quotaCodes';

// Data access for the QUOTA RAISES filed for a fleet account (Story MOTIR-9362 ·
// MOTIR-9457). The table's policy is `app.system_admin` only, so the caller holds
// a `withSystemContext` transaction.

export type FleetQuotaRequestCreateInput = Prisma.FleetQuotaRequestUncheckedCreateInput;

export const fleetQuotaRequestRepository = {
  async create(
    data: FleetQuotaRequestCreateInput,
    tx: Prisma.TransactionClient,
  ): Promise<FleetQuotaRequest> {
    return tx.fleetQuotaRequest.create({ data });
  },

  async findById(id: string, tx: Prisma.TransactionClient): Promise<FleetQuotaRequest | null> {
    return tx.fleetQuotaRequest.findUnique({ where: { id } });
  },

  /** The account's open request for this quota, if any — at most one (the
   *  partial unique index `fleet_quota_request_one_open`). */
  async findOpenByShardAndCode(
    shardId: string,
    quotaCode: string,
    tx: Prisma.TransactionClient,
  ): Promise<FleetQuotaRequest | null> {
    return tx.fleetQuotaRequest.findFirst({ where: { shardId, quotaCode, closedAt: null } });
  },

  /** Record one Service Quotas read: its status and granted value, and — when
   *  the status is terminal — the close. */
  async updateRead(
    id: string,
    read: {
      status: FleetQuotaRequestStatus;
      grantedValue: number | null;
      /** The applied quota read when a raise closed (MOTIR-12967). */
      appliedValue?: number | null;
      lastReadAt: Date;
      closedAt: Date | null;
    },
    tx: Prisma.TransactionClient,
  ): Promise<FleetQuotaRequest> {
    return tx.fleetQuotaRequest.update({ where: { id }, data: read });
  },

  /** The open requests, optionally of one kind or one account — oldest first. */
  async listOpen(
    filter: { fleetKind?: string; shardId?: string },
    tx: Prisma.TransactionClient,
  ): Promise<FleetQuotaRequest[]> {
    return tx.fleetQuotaRequest.findMany({
      where: {
        closedAt: null,
        ...(filter.fleetKind !== undefined ? { fleetKind: filter.fleetKind } : {}),
        ...(filter.shardId !== undefined ? { shardId: filter.shardId } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  },

  /** The largest granted value among every quota request of one AWS ACCOUNT —
   *  across all its rows, so the merged account's two rows read one figure
   *  (MOTIR-9586). Null while none reads a granted value. */
  async maxGrantedForAwsAccountInTx(
    awsAccountId: string,
    tx: Prisma.TransactionClient,
    quotaCode: string = DEFAULT_FLEET_QUOTA_CODE,
  ): Promise<number | null> {
    const { _max } = await tx.fleetQuotaRequest.aggregate({
      _max: { grantedValue: true },
      where: { shard: { awsAccountId }, quotaCode },
    });
    return _max.grantedValue;
  },

  /** Every request of one account for one quota, open or closed — newest first.
   *  The On-Demand vCPU quota unless named: the growth pass, the spare's
   *  readiness and an own account's state all read THAT raise, and a Spot raise
   *  (MOTIR-12896) is not the one they wait on. */
  async listByShard(
    shardId: string,
    tx: Prisma.TransactionClient,
    quotaCode: string = DEFAULT_FLEET_QUOTA_CODE,
  ): Promise<FleetQuotaRequest[]> {
    return tx.fleetQuotaRequest.findMany({
      where: { shardId, quotaCode },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /** The requests the growth pass owes an alert (MOTIR-9462), with their
   *  account's name: open since before `openBefore` and never alerted, or closed
   *  `denied` / `not_approved` — or closed with no increase (MOTIR-12967) — and not
   *  alerted since the close. */
  async listToAlertInTx(
    openBefore: Date,
    tx: Prisma.TransactionClient,
  ): Promise<Array<FleetQuotaRequest & { shard: { name: string } }>> {
    return tx.fleetQuotaRequest.findMany({
      where: {
        OR: [
          { closedAt: null, createdAt: { lt: openBefore }, alertedAt: null },
          {
            status: { in: ['denied', 'not_approved'] },
            closedAt: { not: null },
            OR: [{ alertedAt: null }, { alertedAt: { lt: tx.fleetQuotaRequest.fields.closedAt } }],
          },
          // Closed with no increase (MOTIR-12967): AWS closed the case and the
          // account's quota did not move past what it held when the raise was filed.
          // A partial grant read a higher applied value, so it is not here.
          {
            status: { in: ['case_closed', 'invalid_request'] },
            closedAt: { not: null },
            requestedFrom: { not: null },
            appliedValue: { lte: tx.fleetQuotaRequest.fields.requestedFrom },
            OR: [{ alertedAt: null }, { alertedAt: { lt: tx.fleetQuotaRequest.fields.closedAt } }],
          },
        ],
      },
      include: { shard: { select: { name: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  },

  async markAlertedInTx(id: string, at: Date, tx: Prisma.TransactionClient): Promise<void> {
    await tx.fleetQuotaRequest.update({ where: { id }, data: { alertedAt: at } });
  },

  /** A kind's requests still open or closed since `closedSince`, with their
   *  account's name — newest first (MOTIR-9463's `pool-status`). */
  async listRecentByKindInTx(
    fleetKind: string,
    closedSince: Date,
    tx: Prisma.TransactionClient,
  ): Promise<Array<FleetQuotaRequest & { shard: { name: string } }>> {
    return tx.fleetQuotaRequest.findMany({
      where: {
        fleetKind,
        // A Host org's own account is in no shared pool (MOTIR-9588).
        shard: { role: { not: 'org_owned' } },
        OR: [{ closedAt: null }, { closedAt: { gte: closedSince } }],
      },
      include: { shard: { select: { name: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /** Every raise filed against any of these accounts, newest first — an own AWS
   *  account's requests across both rows of the merged pair (MOTIR-9588). */
  async listByShardIdsInTx(
    shardIds: readonly string[],
    tx: Prisma.TransactionClient,
  ): Promise<FleetQuotaRequest[]> {
    return tx.fleetQuotaRequest.findMany({
      where: { shardId: { in: [...shardIds] } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },

  /** Every raise of a fleet kind, however long ago it closed, with its account's
   *  name, newest first — the monitoring page's whole list (MOTIR-9562). */
  async listByKindInTx(
    fleetKind: string,
    tx: Prisma.TransactionClient,
  ): Promise<Array<FleetQuotaRequest & { shard: { name: string } }>> {
    return tx.fleetQuotaRequest.findMany({
      where: { fleetKind },
      include: { shard: { select: { name: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  },
};
