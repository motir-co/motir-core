import { AwsManagementApiError } from '@motir/orchestrator';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import {
  FleetQuotaRequestOpenError,
  QuotaRaiseFilingFailedError,
  QuotaRaiseRefusedError,
  QuotaRequestReadFailedError,
} from '@/lib/ciFleet/errors';
import {
  fleetQuotaRaiseService,
  quotaRequestStatusOf,
  type FleetQuotaRaiseDeps,
  type QuotaRequestRefresh,
} from '@/lib/services/fleetQuotaRaiseService';
import { fleetQuotaRequestService } from '@/lib/services/fleetQuotaRequestService';
import { fleetShardService, type CreateFleetShardInput } from '@/lib/services/fleetShardService';
import { adminDb } from '../helpers/adminDb';
import { FakeOrganization } from '../helpers/addShardFakes';

// THE FLEET'S OWN QUOTA RAISES (Story MOTIR-9362 · MOTIR-9459), against real
// Postgres and a fake AWS organization: file once, idempotently; refuse a raise
// that is not one; refresh each open request until AWS closes it, writing the
// account's applied quota to its row however AWS closed it (MOTIR-11233); one
// failure never stops the others.

const SESSION = {
  accessKeyId: 'ASIAFAKEMEMBER',
  secretAccessKey: 'member-secret-do-not-print',
  sessionToken: 'member-session-token-do-not-print',
  expiration: null,
};
const AT = new Date('2026-10-24T15:00:00.000Z');

let org: FakeOrganization;
const deps = (): FleetQuotaRaiseDeps => ({ management: () => org, now: () => AT });

let seq = 0;
function awsAccount(overrides: Partial<CreateFleetShardInput> = {}) {
  seq += 1;
  return fleetShardService.createShard({
    name: `raise-test-${seq}`,
    fleetKind: 'ci_runner',
    provider: 'aws',
    state: 'active',
    githubOrg: `motir-raise-${seq}`,
    githubInstallationId: `${8000 + seq}`,
    awsAccountId: `33334444${String(seq).padStart(4, '0')}`,
    awsRegion: 'us-east-1',
    credentialRef: 'FLEET_AWS_TEST',
    limits: { vcpuQuota: 64, githubApiPerHour: 15000 },
    limitsSource: { vcpuQuota: 'provider_read', githubApiPerHour: 'documented' },
    ...overrides,
  });
}

const ok = (r: QuotaRequestRefresh) => ('failure' in r ? null : r);

beforeEach(async () => {
  await adminDb.fleetGrowthEvent.deleteMany({});
  await adminDb.fleetQuotaRequest.deleteMany({});
  await adminDb.fleetShard.deleteMany({});
  org = new FakeOrganization(SESSION);
});

afterAll(async () => {
  await adminDb.fleetShard.deleteMany({});
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('fileRaise', () => {
  it('calls AWS once and stores the request with its AWS id, pending', async () => {
    const shard = await awsAccount();
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    expect(request).toMatchObject({
      shardId: shard.id,
      quotaCode: 'L-1216C47A',
      desiredValue: 200,
      awsRequestId: 'quota-req-1',
      status: 'pending',
    });
    expect(org.calls.filter((c) => c.startsWith('requestVcpuQuotaIncrease'))).toEqual([
      `requestVcpuQuotaIncrease:${shard.aws!.accountId}:200`,
    ]);
  });

  it('again for the same account and value answers the open request with no AWS call', async () => {
    const shard = await awsAccount();
    const first = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    const callsBefore = org.calls.length;
    const again = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    expect(again.id).toBe(first.id);
    expect(org.calls.length).toBe(callsBefore);
  });

  it('another value while one is open is refused before AWS', async () => {
    const shard = await awsAccount();
    await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    const callsBefore = org.calls.length;
    await expect(fleetQuotaRaiseService.fileRaise(shard.id, 400, deps())).rejects.toBeInstanceOf(
      FleetQuotaRequestOpenError,
    );
    expect(org.calls.length).toBe(callsBefore);
  });

  it('a desired value not above the granted quota is refused and files nothing', async () => {
    const shard = await awsAccount();
    for (const desired of [64, 32]) {
      await expect(
        fleetQuotaRaiseService.fileRaise(shard.id, desired, deps()),
      ).rejects.toBeInstanceOf(QuotaRaiseRefusedError);
    }
    expect(org.quotaRequests.size).toBe(0);
    expect(await adminDb.fleetQuotaRequest.count()).toBe(0);
  });

  it('works for a provisioning spare with no quota recorded yet', async () => {
    const spare = await awsAccount({ role: 'spare', state: 'provisioning', limits: {} });
    const request = await fleetQuotaRaiseService.fileRaise(spare.id, 200, deps());
    expect(request).toMatchObject({ shardId: spare.id, status: 'pending' });
  });

  it('adopts the open AWS request when an earlier filing was accepted but never stored', async () => {
    const shard = await awsAccount();
    org.quotaRequests.set('quota-req-orphan', {
      accountId: shard.aws!.accountId,
      status: 'CASE_OPENED',
      desiredValue: 200,
      quotaCode: 'L-1216C47A',
    });
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    expect(request).toMatchObject({ awsRequestId: 'quota-req-orphan', status: 'case_opened' });
  });

  it('an AWS refusal is a typed failure with AWS’s code and stores nothing', async () => {
    const shard = await awsAccount();
    org.requestFailure = new AwsManagementApiError('service-quotas', 'QuotaExceededException', 400);
    const err = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps()).catch((e) => e);
    expect(err).toBeInstanceOf(QuotaRaiseFilingFailedError);
    expect(err).toMatchObject({ shardId: shard.id, reason: 'QuotaExceededException' });
    expect(await adminDb.fleetQuotaRequest.count()).toBe(0);
  });
});

describe('the Spot quota raise (MOTIR-12896)', () => {
  const SPOT = 'L-34B43A08';

  it('files a raise of L-34B43A08 beside an open On-Demand one, each with its own request', async () => {
    const shard = await awsAccount();
    const onDemand = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    const spot = await fleetQuotaRaiseService.fileRaise(shard.id, 300, deps(), SPOT);
    expect(onDemand.quotaCode).toBe('L-1216C47A');
    expect(spot).toMatchObject({ shardId: shard.id, quotaCode: SPOT, desiredValue: 300 });
    expect(spot.awsRequestId).not.toBe(onDemand.awsRequestId);

    // The same value again answers the open Spot request; another value is refused.
    const callsBefore = org.calls.length;
    expect((await fleetQuotaRaiseService.fileRaise(shard.id, 300, deps(), SPOT)).id).toBe(spot.id);
    expect(org.calls.length).toBe(callsBefore);
    await expect(
      fleetQuotaRaiseService.fileRaise(shard.id, 400, deps(), SPOT),
    ).rejects.toBeInstanceOf(FleetQuotaRequestOpenError);
  });

  it('compares the desired value with the granted SPOT quota, not the On-Demand one', async () => {
    // On-Demand 64 would refuse 50; the Spot quota, never read, does not.
    const shard = await awsAccount();
    const filed = await fleetQuotaRaiseService.fileRaise(shard.id, 50, deps(), SPOT);
    expect(filed.quotaCode).toBe(SPOT);

    const known = await awsAccount();
    await adminDb.fleetShard.update({ where: { id: known.id }, data: { vcpuSpotQuota: 32 } });
    await expect(
      fleetQuotaRaiseService.fileRaise(known.id, 32, deps(), SPOT),
    ).rejects.toBeInstanceOf(QuotaRaiseRefusedError);
    expect(org.quotaRequests.size).toBe(1);
  });

  it('refuses a quota code the fleet does not raise, before AWS', async () => {
    const shard = await awsAccount();
    await expect(
      fleetQuotaRaiseService.fileRaise(shard.id, 300, deps(), 'L-0DA4673D'),
    ).rejects.toBeInstanceOf(QuotaRaiseRefusedError);
    expect(org.quotaRequests.size).toBe(0);
  });

  it('adopts an open Spot request AWS holds but Motir never stored, not an On-Demand one', async () => {
    const shard = await awsAccount();
    org.quotaRequests.set('quota-req-ondemand', {
      accountId: shard.aws!.accountId,
      status: 'PENDING',
      desiredValue: 200,
      quotaCode: 'L-1216C47A',
    });
    org.quotaRequests.set('quota-req-spot', {
      accountId: shard.aws!.accountId,
      status: 'CASE_OPENED',
      desiredValue: 300,
      quotaCode: SPOT,
    });
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 300, deps(), SPOT);
    expect(request).toMatchObject({ awsRequestId: 'quota-req-spot', quotaCode: SPOT });
  });

  it('an approved Spot raise closes and writes the applied Spot quota to its own column only', async () => {
    const shard = await awsAccount();
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 300, deps(), SPOT);
    org.settleQuotaRequest(request.awsRequestId, 'APPROVED', 300);

    const [read] = await fleetQuotaRaiseService.refreshOpenRequests('ci_runner', deps());

    expect(ok(read!)).toMatchObject({ status: 'approved', grantedValue: 300, closed: true });
    const row = await adminDb.fleetShard.findUniqueOrThrow({ where: { id: shard.id } });
    expect(row.vcpuSpotQuota).toBe(300);
    // The On-Demand quota, its source and its read time are the On-Demand raise's.
    expect(row.vcpuQuota).toBe(64);
    expect(row.limitsSource).toEqual({
      vcpuQuota: 'provider_read',
      githubApiPerHour: 'documented',
    });
    expect(org.calls.filter((c) => c.startsWith('readSpotQuota'))).toHaveLength(1);
  });

  it('a Spot request AWS closed unapproved still records the applied Spot quota', async () => {
    const shard = await awsAccount();
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 300, deps(), SPOT);
    org.settleQuotaRequest(request.awsRequestId, 'CASE_CLOSED');
    org.spotQuotaByAccount.set(shard.aws!.accountId, 128);

    await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps());

    const row = await adminDb.fleetShard.findUniqueOrThrow({ where: { id: shard.id } });
    expect(row.vcpuSpotQuota).toBe(128);
    expect((await fleetQuotaRequestService.getRequest(request.id)).grantedValue).toBeNull();
  });
});

describe('refreshOpenRequests', () => {
  it('stores each read; an approved one closes and writes its grant to the row once', async () => {
    const shard = await awsAccount();
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());

    let [read] = await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps());
    expect(ok(read!)).toMatchObject({ status: 'pending', closed: false, grantedValue: null });

    org.settleQuotaRequest(request.awsRequestId, 'CASE_OPENED');
    [read] = await fleetQuotaRaiseService.refreshOpenRequests('ci_runner', deps());
    expect(ok(read!)).toMatchObject({ status: 'case_opened', closed: false });

    org.settleQuotaRequest(request.awsRequestId, 'APPROVED', 192);
    [read] = await fleetQuotaRaiseService.refreshOpenRequests('ci_runner', deps());
    expect(ok(read!)).toMatchObject({ status: 'approved', grantedValue: 192, closed: true });

    const stored = await fleetQuotaRequestService.getRequest(request.id);
    expect(stored).toMatchObject({
      status: 'approved',
      grantedValue: 192,
      lastReadAt: AT.toISOString(),
      closedAt: AT.toISOString(),
    });
    const row = await fleetShardService.getShard(shard.id);
    expect(row.limits).toMatchObject({ vcpuQuota: 192, githubApiPerHour: 15000 });
    expect(row.limitsSource).toEqual({ vcpuQuota: 'raised', githubApiPerHour: 'documented' });

    expect(await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps())).toEqual([]);
  });

  it.each(['DENIED', 'NOT_APPROVED', 'CASE_CLOSED', 'INVALID_REQUEST'])(
    'a %s request closes, and the row is left alone while AWS still applies its quota',
    async (awsStatus) => {
      const shard = await awsAccount();
      org.quotaByAccount.set(shard.aws!.accountId, 64); // AWS applied nothing
      const request = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
      org.settleQuotaRequest(request.awsRequestId, awsStatus);
      const before = await adminDb.fleetShard.findUniqueOrThrow({ where: { id: shard.id } });

      const [read] = await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps());

      expect(ok(read!)).toMatchObject({
        status: quotaRequestStatusOf(awsStatus),
        grantedValue: null,
        closed: true,
      });
      const after = await adminDb.fleetShard.findUniqueOrThrow({ where: { id: shard.id } });
      expect(after.vcpuQuota).toBe(64);
      expect(after.updatedAt).toEqual(before.updatedAt);
      expect(await fleetQuotaRequestService.listOpen()).toEqual([]);
    },
  );

  // MOTIR-11233: ci-runner-pool-1 asked for 2500, AWS applied 300 and closed the
  // case CASE_CLOSED — the row kept its 32 and the spare was never ready.
  it.each(['DENIED', 'NOT_APPROVED', 'CASE_CLOSED', 'INVALID_REQUEST'])(
    'a %s request AWS closed after applying an increase leaves the row at the applied value',
    async (awsStatus) => {
      const shard = await awsAccount({ role: 'spare', state: 'provisioning' });
      const request = await fleetQuotaRaiseService.fileRaise(shard.id, 2500, deps());
      org.settleQuotaRequest(request.awsRequestId, awsStatus);
      org.quotaByAccount.set(shard.aws!.accountId, 300);

      const [read] = await fleetQuotaRaiseService.refreshOpenRequests('ci_runner', deps());

      expect(ok(read!)).toMatchObject({ status: quotaRequestStatusOf(awsStatus), closed: true });
      const row = await fleetShardService.getShard(shard.id);
      expect(row.limits).toMatchObject({ vcpuQuota: 300, githubApiPerHour: 15000 });
      expect(row.limitsSource).toEqual({
        vcpuQuota: 'provider_read',
        githubApiPerHour: 'documented',
      });
      expect(row.limitsVerifiedAt).toBe(AT.toISOString());
      // The request records a grant only when AWS approved it.
      expect((await fleetQuotaRequestService.getRequest(request.id)).grantedValue).toBeNull();
    },
  );

  it('a closed request whose applied quota cannot be read stays open for the next pass', async () => {
    const shard = await awsAccount();
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    org.settleQuotaRequest(request.awsRequestId, 'CASE_CLOSED');
    org.readFailures.set(
      shard.aws!.accountId,
      new AwsManagementApiError('service-quotas', 'TooManyRequestsException', 429),
    );

    const [read] = await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps());

    expect('failure' in read! && read.failure).toMatchObject({
      shardId: shard.id,
      reason: 'TooManyRequestsException',
    });
    expect(await fleetQuotaRequestService.getRequest(request.id)).toEqual(request);
    expect((await fleetShardService.getShard(shard.id)).limits.vcpuQuota).toBe(64);
  });

  it('an open request reads no quota — only its status', async () => {
    const shard = await awsAccount();
    await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps());
    expect(org.calls.some((c) => c.startsWith('readVcpuQuota'))).toBe(false);
  });

  it('a failed read is a typed failure, leaves that request, and the others are read', async () => {
    const broken = await awsAccount();
    const fine = await awsAccount();
    const brokenRequest = await fleetQuotaRaiseService.fileRaise(broken.id, 200, deps());
    const fineRequest = await fleetQuotaRaiseService.fileRaise(fine.id, 300, deps());
    org.requestReadFailures.set(
      brokenRequest.awsRequestId,
      new AwsManagementApiError('service-quotas', 'TooManyRequestsException', 429),
    );
    org.settleQuotaRequest(fineRequest.awsRequestId, 'APPROVED');

    const results = await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps());

    const failed = results.find((r) => r.requestId === brokenRequest.id)!;
    expect('failure' in failed && failed.failure).toBeInstanceOf(QuotaRequestReadFailedError);
    expect('failure' in failed && failed.failure).toMatchObject({
      shardId: broken.id,
      reason: 'TooManyRequestsException',
    });
    expect(await fleetQuotaRequestService.getRequest(brokenRequest.id)).toEqual(brokenRequest);
    expect(ok(results.find((r) => r.requestId === fineRequest.id)!)).toMatchObject({
      status: 'approved',
      grantedValue: 300,
    });
  });

  it('an AWS status outside the seven is refused and nothing is written for it', async () => {
    const shard = await awsAccount();
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    org.settleQuotaRequest(request.awsRequestId, 'ESCALATED');

    const [read] = await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps());

    expect('failure' in read! && read.failure.reason).toBe('UnknownStatus:ESCALATED');
    expect(await fleetQuotaRequestService.getRequest(request.id)).toEqual(request);
  });

  it('no credential or session token appears in a result or a failure', async () => {
    const shard = await awsAccount();
    const request = await fleetQuotaRaiseService.fileRaise(shard.id, 200, deps());
    org.requestReadFailures.set(request.awsRequestId, new Error(SESSION.sessionToken));
    const results = await fleetQuotaRaiseService.refreshOpenRequests(undefined, deps());
    const printed = JSON.stringify(results, (_k, v: unknown) =>
      v instanceof Error ? { ...v, message: v.message } : v,
    );
    for (const secret of Object.values(SESSION).filter((v): v is string => !!v)) {
      expect(printed).not.toContain(secret);
    }
  });
});
