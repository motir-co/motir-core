import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { getSession } from '@/lib/auth';
import type { PlatformPrincipal } from '@/lib/platform/auth';
import { NotPlatformStaffError, PlatformOrganizationNotFoundError } from '@/lib/platform/errors';
import {
  GatewaySelfServeKeyConfigError,
  GatewaySelfServeKeyUnavailableError,
} from '@/lib/gateway/errors';
import { retrySelfServeKeyRevokeAction } from '@/app/(admin)/admin/tenants/[orgId]/lifecycleActions';
import { platformOrgLifecycleService } from '@/lib/services/platformOrgLifecycleService';
import { workspacesService } from '@/lib/services/workspacesService';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

/**
 * A SUSPENDED ORGANIZATION'S SELF-SERVE KEYS ARE CUT OFF (Story MOTIR-12472).
 *
 * The suspension commits, then the gateway's org-wide revoke runs once; its count
 * rides back on the suspend result, a failure leaves the suspension in place with
 * `selfServeKeyRevoke: null`, and the tenant page's retry runs the same revoke and
 * writes one `org.selfserve_keys_revoke` row carrying its outcome. The gateway
 * client is the one external boundary, faked at its module; everything else runs on
 * the real database.
 */

const revokeSelfServeKeysForOrg = vi.fn();
vi.mock('@/lib/gateway/selfServeKeyClient', () => ({
  revokeSelfServeKeysForOrg: (...a: unknown[]) => revokeSelfServeKeysForOrg(...a),
}));

vi.mock('@/lib/platform/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/platform/auth')>('@/lib/platform/auth');
  return {
    ...actual,
    requirePlatformStaff: vi.fn(
      async (minimum: 'support' | 'operator' | 'superadmin' = 'support') => {
        if (!currentPrincipal) throw new NotPlatformStaffError();
        if (!actual.platformRoleAtLeast(currentPrincipal.role, minimum)) {
          throw new NotPlatformStaffError();
        }
        return currentPrincipal;
      },
    ),
  };
});
const revalidatePath = vi.fn();
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000', 'x-forwarded-proto': 'http' }),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  return { ...actual, getSession: vi.fn() };
});

let currentPrincipal: PlatformPrincipal | null = null;
let seq = 0;

async function seedOperator(role: 'support' | 'operator' | 'superadmin' = 'superadmin') {
  const user = await createTestUser({ email: `ops+keyrevoke-${role}-${++seq}@moooon.net` });
  await adminDb.user.update({ where: { id: user.id }, data: { platformRole: role } });
  return { userId: user.id, email: user.email, role } satisfies PlatformPrincipal;
}

async function seedOrg(name = 'Acme') {
  const user = await createTestUser({ email: `member-keyrevoke-${++seq}@example.com` });
  const { workspace } = await workspacesService.createWorkspace({ name, ownerUserId: user.id });
  vi.mocked(getSession).mockResolvedValue({
    user: { id: user.id, email: user.email, name: user.name },
  } as never);
  return workspace.organizationId;
}

const auditRows = () => adminDb.platformAuditLog.findMany({ orderBy: { createdAt: 'asc' } });

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_audit_log" RESTART IDENTITY CASCADE');
  await truncateAuthTables();
  currentPrincipal = await seedOperator();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('suspend revokes the organization’s self-serve keys', () => {
  it('calls the org-wide revoke once, with the org id, AFTER the suspension committed', async () => {
    const organizationId = await seedOrg();
    let suspendedAtCallTime: Date | null = null;
    revokeSelfServeKeysForOrg.mockImplementation(async (id: string) => {
      suspendedAtCallTime = (await adminDb.organization.findUniqueOrThrow({ where: { id } }))
        .suspendedAt;
      return { coreOrganizationId: id, revoked: 3 };
    });

    const result = await platformOrgLifecycleService.suspend(
      currentPrincipal!,
      organizationId,
      'Unpaid since August',
    );

    expect(revokeSelfServeKeysForOrg).toHaveBeenCalledTimes(1);
    expect(revokeSelfServeKeysForOrg).toHaveBeenCalledWith(organizationId);
    expect(suspendedAtCallTime).not.toBeNull();
    expect(result.selfServeKeyRevoke).toEqual({ revoked: 3 });
    expect(result.fleetStop).toEqual({ runsCancelled: 0, containersStopped: 0, failures: 0 });
  });

  it('reports zero as a count, not a failure', async () => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockResolvedValue({ coreOrganizationId: organizationId, revoked: 0 });
    const result = await platformOrgLifecycleService.suspend(
      currentPrincipal!,
      organizationId,
      'x',
    );
    expect(result.selfServeKeyRevoke).toEqual({ revoked: 0 });
  });

  it.each([
    ['the gateway is unreachable', new GatewaySelfServeKeyUnavailableError('down')],
    ['the mint secret is unset', new GatewaySelfServeKeyConfigError('no secret')],
    ['any other error', new Error('boom')],
  ])('still suspends when %s: result null, one audit row, failure logged', async (_n, error) => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockRejectedValue(error);

    const result = await platformOrgLifecycleService.suspend(
      currentPrincipal!,
      organizationId,
      'Abuse report',
    );

    expect(result.selfServeKeyRevoke).toBeNull();
    expect(result.organization.suspended).toBe(true);
    expect(result.fleetStop).toEqual({ runsCancelled: 0, containersStopped: 0, failures: 0 });
    const org = await adminDb.organization.findUniqueOrThrow({ where: { id: organizationId } });
    expect(org.suspendedAt).not.toBeNull();
    const rows = await auditRows();
    expect(rows.map((r) => r.action)).toEqual(['org.suspend']);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('self-serve key revoke failed'),
      expect.objectContaining({ organizationId }),
    );
  });

  it('logs a non-Error rejection as unknown', async () => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockRejectedValue('nope');
    await platformOrgLifecycleService.suspend(currentPrincipal!, organizationId, 'x');
    expect(console.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ detail: 'unknown' }),
    );
  });

  it('makes no gateway call when the suspension itself is refused', async () => {
    const organizationId = await seedOrg();
    await expect(
      platformOrgLifecycleService.suspend(currentPrincipal!, organizationId, '   '),
    ).rejects.toThrow();
    expect(revokeSelfServeKeysForOrg).not.toHaveBeenCalled();
  });
});

describe('retrySelfServeKeyRevoke', () => {
  it('calls the same revoke once, returns the count and writes one row naming the outcome', async () => {
    const organizationId = await seedOrg('Acme Corp');
    revokeSelfServeKeysForOrg.mockResolvedValue({ coreOrganizationId: organizationId, revoked: 2 });

    const result = await platformOrgLifecycleService.retrySelfServeKeyRevoke(
      currentPrincipal!,
      organizationId,
    );

    expect(result).toEqual({ revoked: 2 });
    expect(revokeSelfServeKeysForOrg).toHaveBeenCalledTimes(1);
    expect(revokeSelfServeKeysForOrg).toHaveBeenCalledWith(organizationId);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'org.selfserve_keys_revoke',
      targetKind: 'organization',
      targetId: organizationId,
      targetLabel: 'Acme Corp',
      organizationId,
      actorUserId: currentPrincipal!.userId,
      metadata: { outcome: 'revoked', revoked: 2 },
    });
    expect(rows[0]!.reason?.trim().length).toBeGreaterThan(0);
  });

  it('resolves zero when the gateway had nothing left to revoke', async () => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockResolvedValue({ coreOrganizationId: organizationId, revoked: 0 });
    await expect(
      platformOrgLifecycleService.retrySelfServeKeyRevoke(currentPrincipal!, organizationId),
    ).resolves.toEqual({ revoked: 0 });
  });

  it('resolves null on a gateway failure, never throws, and records the failure marker', async () => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockRejectedValue(new GatewaySelfServeKeyUnavailableError('down'));

    await expect(
      platformOrgLifecycleService.retrySelfServeKeyRevoke(currentPrincipal!, organizationId),
    ).resolves.toBeNull();

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'org.selfserve_keys_revoke',
      metadata: { outcome: 'failed' },
    });
  });

  it.each(['operator', 'support'] as const)(
    'refuses a %s before any gateway call or row',
    async (role) => {
      const organizationId = await seedOrg();
      currentPrincipal = await seedOperator(role);
      await expect(
        platformOrgLifecycleService.retrySelfServeKeyRevoke(currentPrincipal, organizationId),
      ).rejects.toBeInstanceOf(NotPlatformStaffError);
      expect(revokeSelfServeKeysForOrg).not.toHaveBeenCalled();
      expect(await auditRows()).toHaveLength(0);
    },
  );

  it('refuses no principal', async () => {
    const organizationId = await seedOrg();
    const principal = currentPrincipal!;
    currentPrincipal = null;
    await expect(
      platformOrgLifecycleService.retrySelfServeKeyRevoke(principal, organizationId),
    ).rejects.toBeInstanceOf(NotPlatformStaffError);
    expect(revokeSelfServeKeysForOrg).not.toHaveBeenCalled();
  });

  it('throws not-found for an unknown organization with no gateway call and no row', async () => {
    await expect(
      platformOrgLifecycleService.retrySelfServeKeyRevoke(currentPrincipal!, 'org_missing'),
    ).rejects.toBeInstanceOf(PlatformOrganizationNotFoundError);
    expect(revokeSelfServeKeysForOrg).not.toHaveBeenCalled();
    expect(await auditRows()).toHaveLength(0);
  });
});

describe('reactivation does not undo the revoke', () => {
  it('makes no gateway call and leaves the revoke to stand', async () => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockResolvedValue({ coreOrganizationId: organizationId, revoked: 1 });
    await platformOrgLifecycleService.suspend(currentPrincipal!, organizationId, 'first');
    revokeSelfServeKeysForOrg.mockClear();

    await platformOrgLifecycleService.reactivate(currentPrincipal!, organizationId, 'paid');

    expect(revokeSelfServeKeysForOrg).not.toHaveBeenCalled();
  });
});

describe('retrySelfServeKeyRevokeAction', () => {
  it('is ok with the gateway’s count and revalidates the tenant page', async () => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockResolvedValue({ coreOrganizationId: organizationId, revoked: 4 });
    await expect(retrySelfServeKeyRevokeAction(organizationId)).resolves.toEqual({
      ok: true,
      result: { revoked: 4 },
    });
    expect(revalidatePath).toHaveBeenCalledWith(`/admin/tenants/${organizationId}`);
  });

  it('is ok with zero', async () => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockResolvedValue({ coreOrganizationId: organizationId, revoked: 0 });
    await expect(retrySelfServeKeyRevokeAction(organizationId)).resolves.toEqual({
      ok: true,
      result: { revoked: 0 },
    });
  });

  it('is KEYS_REVOKE_FAILED when the revoke returned null, and still revalidates', async () => {
    const organizationId = await seedOrg();
    revokeSelfServeKeysForOrg.mockRejectedValue(new GatewaySelfServeKeyUnavailableError('down'));
    await expect(retrySelfServeKeyRevokeAction(organizationId)).resolves.toEqual({
      ok: false,
      code: 'KEYS_REVOKE_FAILED',
    });
    expect(revalidatePath).toHaveBeenCalledWith(`/admin/tenants/${organizationId}`);
  });

  it('is NOT_FOUND for an unknown organization', async () => {
    await expect(retrySelfServeKeyRevokeAction('org_missing')).resolves.toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
  });

  it('is NOT_PERMITTED for a caller who is not a superadmin', async () => {
    const organizationId = await seedOrg();
    currentPrincipal = await seedOperator('operator');
    await expect(retrySelfServeKeyRevokeAction(organizationId)).resolves.toEqual({
      ok: false,
      code: 'NOT_PERMITTED',
    });
    expect(revokeSelfServeKeysForOrg).not.toHaveBeenCalled();
  });
});
