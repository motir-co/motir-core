import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { requireGatewayOrg, requireGatewayPerson } from '@/lib/gatewaySite/access';
import { GatewayAccessError } from '@/lib/gatewaySite/errors';
import { gatewayResourceUrl, mcpResourceUrl } from '@/lib/oauth/config';
import {
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import { organizationMembershipRepository } from '@/lib/repositories/organizationMembershipRepository';
import { workspacesService } from '@/lib/services/workspacesService';
import { createTestUser } from '../fixtures/userFixtures';
import { createTestWorkspace } from '../fixtures/workspaceFixtures';
import { withTokenFor } from '../fixtures/apiV1Fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  configureGateway,
  gatewayRequest,
  OTHER_CLIENT_ID,
  seedOAuthClients,
  setGatewayEnv,
  storeGatewayToken,
} from '../helpers/gatewayTokens';

// The gateway website's door (Story MOTIR-12632 · Subtask MOTIR-12642):
// `requireGatewayPerson` and `requireGatewayOrg`, against the real database and
// stored tokens. Every refusal, the order of refusals, and the membership reads
// as the restricted role.

const URL_ = 'http://localhost:3000/api/gateway/anything';
const saved = {
  secret: process.env[GATEWAY_SITE_CLIENT_SECRET_ENV],
  origin: process.env[GATEWAY_SITE_ORIGIN_ENV],
};

beforeEach(async () => {
  await truncateAuthTables();
  configureGateway();
  await seedOAuthClients();
});
afterEach(() => setGatewayEnv(saved.secret, saved.origin));
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof GatewayAccessError) return `${err.status} ${err.code}`;
    throw err;
  }
  return 'allowed';
}

async function personWithOrg() {
  const { workspace, owner } = await createTestWorkspace();
  return { user: owner, organizationId: workspace.organizationId };
}

describe('requireGatewayPerson', () => {
  it('answers the person a live gateway token was issued to', async () => {
    const user = await createTestUser({ name: 'Ada' });
    const bearer = await storeGatewayToken(user.id);
    expect(await requireGatewayPerson(gatewayRequest(URL_, bearer))).toEqual({
      id: user.id,
      name: 'Ada',
      email: user.email,
      platformSuperadmin: false,
    });
  });

  it('answers the SAME 401 for every unusable token', async () => {
    const { workspace, owner: user } = await createTestWorkspace();
    // A real personal access token: as a bearer here, and its row as the
    // connection an MCP token is bound to.
    const pat = await withTokenFor(user, workspace);
    const cases: Array<[string, string | undefined]> = [
      ['no header', undefined],
      ['empty bearer', ''],
      ['unknown', 'not-a-stored-token'],
      ['expired', await storeGatewayToken(user.id, { expiresAt: new Date(Date.now() - 1000) })],
      ['revoked', await storeGatewayToken(user.id, { revoked: new Date() })],
      ['another client', await storeGatewayToken(user.id, { clientId: OTHER_CLIENT_ID })],
      ['another resource', await storeGatewayToken(user.id, { resources: [mcpResourceUrl()] })],
      [
        'an extra resource',
        await storeGatewayToken(user.id, { resources: [gatewayResourceUrl(), mcpResourceUrl()] }),
      ],
      ['no resource', await storeGatewayToken(user.id, { resources: [] })],
      ['no person', await storeGatewayToken(user.id, { userId: null })],
      ['a personal access token', pat.token],
      [
        'bound to a connection (an MCP token)',
        await storeGatewayToken(user.id, { referenceId: pat.tokenId }),
      ],
      [
        'an MCP client’s token for the gateway resource',
        await storeGatewayToken(user.id, { clientId: OTHER_CLIENT_ID, referenceId: pat.tokenId }),
      ],
    ];
    for (const [name, bearer] of cases) {
      const req =
        bearer === ''
          ? new Request(URL_, { headers: { authorization: 'Bearer ' } })
          : gatewayRequest(URL_, bearer);
      expect(await refusal(requireGatewayPerson(req)), name).toBe('401 unauthorized');
    }
  });

  it('refuses every token while either gateway variable is unset', async () => {
    const user = await createTestUser();
    const bearer = await storeGatewayToken(user.id);
    configureGateway();
    delete process.env[GATEWAY_SITE_CLIENT_SECRET_ENV];
    expect(await refusal(requireGatewayPerson(gatewayRequest(URL_, bearer)))).toBe(
      '401 unauthorized',
    );
    // The other variable alone (`undefined` would take the helper's default).
    configureGateway();
    delete process.env[GATEWAY_SITE_ORIGIN_ENV];
    expect(await refusal(requireGatewayPerson(gatewayRequest(URL_, bearer)))).toBe(
      '401 unauthorized',
    );
  });

  it('a suspended person is 403 account_suspended from the next call, and works again once lifted', async () => {
    const user = await createTestUser();
    const bearer = await storeGatewayToken(user.id);
    await adminDb.user.update({ where: { id: user.id }, data: { suspendedAt: new Date() } });
    expect(await refusal(requireGatewayPerson(gatewayRequest(URL_, bearer)))).toBe(
      '403 account_suspended',
    );
    await adminDb.user.update({ where: { id: user.id }, data: { suspendedAt: null } });
    expect(await refusal(requireGatewayPerson(gatewayRequest(URL_, bearer)))).toBe('allowed');
  });
});

describe('requireGatewayOrg', () => {
  it('answers the person, the org and their role', async () => {
    const { user, organizationId } = await personWithOrg();
    const bearer = await storeGatewayToken(user.id);
    const access = await requireGatewayOrg(gatewayRequest(URL_, bearer), organizationId, {
      billing: true,
    });
    expect(access.person.id).toBe(user.id);
    expect(access.organization.id).toBe(organizationId);
    expect(access.role).toBe('owner');
  });

  it('refuses in order: token, account, membership, org suspension, billing', async () => {
    const { user, organizationId } = await personWithOrg();
    const other = await personWithOrg();
    const member = await createTestUser();
    await adminDb.organizationMembership.create({
      data: { organizationId, userId: member.id, role: 'member' },
    });
    const ownerBearer = await storeGatewayToken(user.id);
    const memberBearer = await storeGatewayToken(member.id);
    const req = (b: string) => gatewayRequest(URL_, b);

    expect(
      await refusal(requireGatewayOrg(gatewayRequest(URL_), organizationId, { billing: false })),
    ).toBe('401 unauthorized');
    // Not a member, and an org that does not exist: one answer.
    expect(
      await refusal(requireGatewayOrg(req(ownerBearer), other.organizationId, { billing: false })),
    ).toBe('403 not_a_member');
    expect(
      await refusal(requireGatewayOrg(req(ownerBearer), 'org_does_not_exist', { billing: false })),
    ).toBe('403 not_a_member');
    // A member without billing rights.
    expect(
      await refusal(requireGatewayOrg(req(memberBearer), organizationId, { billing: true })),
    ).toBe('403 billing_required');
    expect(
      await refusal(requireGatewayOrg(req(memberBearer), organizationId, { billing: false })),
    ).toBe('allowed');

    await adminDb.organization.update({
      where: { id: organizationId },
      data: { suspendedAt: new Date() },
    });
    // A member of a suspended org asking for billing rights is told org_suspended;
    // a non-member of a suspended org is told not_a_member.
    expect(
      await refusal(requireGatewayOrg(req(memberBearer), organizationId, { billing: true })),
    ).toBe('403 org_suspended');
    const stranger = await createTestUser();
    expect(
      await refusal(
        requireGatewayOrg(req(await storeGatewayToken(stranger.id)), organizationId, {
          billing: false,
        }),
      ),
    ).toBe('403 not_a_member');

    await adminDb.user.update({ where: { id: member.id }, data: { suspendedAt: new Date() } });
    expect(
      await refusal(requireGatewayOrg(req(memberBearer), organizationId, { billing: false })),
    ).toBe('403 account_suspended');
  });

  it('with one unchanged token, a role change, a removal and an org suspension hold from the next call', async () => {
    const { organizationId } = await personWithOrg();
    const person = await createTestUser();
    await adminDb.organizationMembership.create({
      data: { organizationId, userId: person.id, role: 'admin' },
    });
    const bearer = await storeGatewayToken(person.id);
    const ask = () =>
      refusal(requireGatewayOrg(gatewayRequest(URL_, bearer), organizationId, { billing: true }));

    expect(await ask()).toBe('allowed');
    await adminDb.organizationMembership.update({
      where: { organizationId_userId: { organizationId, userId: person.id } },
      data: { role: 'member' },
    });
    expect(await ask()).toBe('403 billing_required');
    await adminDb.organizationMembership.update({
      where: { organizationId_userId: { organizationId, userId: person.id } },
      data: { role: 'admin' },
    });
    await adminDb.organization.update({
      where: { id: organizationId },
      data: { suspendedAt: new Date() },
    });
    expect(await ask()).toBe('403 org_suspended');
    await adminDb.organizationMembership.delete({
      where: { organizationId_userId: { organizationId, userId: person.id } },
    });
    expect(await ask()).toBe('403 not_a_member');
  });
});

// ── the membership reads as the restricted role ──────────────────────────────

/** Run `fn` as the non-bypass `motir_app` role with only the person bound —
 *  the dev/CI connection bypasses RLS, so without the switch these would
 *  assert the opposite of production. */
async function asAppRole<T>(
  userId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.user_id', ${userId}, true)`;
    await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
    return fn(tx);
  });
}

describe('the membership reads, as the restricted database role', () => {
  it('find the person’s own org and not one they are not in', async () => {
    const mine = await personWithOrg();
    const theirs = await personWithOrg();
    const own = await asAppRole(mine.user.id, (tx) =>
      organizationMembershipRepository.findByOrgAndUserWithOrgStateInTx(
        mine.organizationId,
        mine.user.id,
        tx,
      ),
    );
    expect(own?.organization.id).toBe(mine.organizationId);
    const foreign = await asAppRole(mine.user.id, (tx) =>
      organizationMembershipRepository.findByOrgAndUserWithOrgStateInTx(
        theirs.organizationId,
        theirs.user.id,
        tx,
      ),
    );
    expect(foreign).toBeNull();
    const listed = await asAppRole(mine.user.id, (tx) =>
      organizationMembershipRepository.findWithOrgStateByUser(mine.user.id, tx),
    );
    expect(listed.map((m) => m.organizationId)).toEqual([mine.organizationId]);
    const count = await asAppRole(mine.user.id, (tx) =>
      organizationMembershipRepository.countByUser(theirs.user.id, tx),
    );
    expect(count).toBe(0);
  });
});

describe('workspacesService.ensureOwnOrganization', () => {
  it('creates nothing for a person who belongs to an org, a suspended one included', async () => {
    const { user, organizationId } = await personWithOrg();
    await adminDb.organization.update({
      where: { id: organizationId },
      data: { suspendedAt: new Date() },
    });
    expect(
      await workspacesService.ensureOwnOrganization({ userId: user.id, userName: user.name }),
    ).toEqual({ created: false });
    expect(await adminDb.organizationMembership.count({ where: { userId: user.id } })).toBe(1);
  });

  it('retries a taken address name with a suffix', async () => {
    const taken = await createTestUser({ name: 'Grace' });
    await createTestWorkspace({ ownerUserId: taken.id, name: "Grace's Workspace" });
    const person = await createTestUser({ name: 'Grace' });
    expect(
      await workspacesService.ensureOwnOrganization({ userId: person.id, userName: person.name }),
    ).toEqual({ created: true });
    const org = await adminDb.organizationMembership.findFirst({
      where: { userId: person.id },
      include: { organization: true },
    });
    expect(org?.organization.slug).toMatch(/^grace-s-workspace-[a-z0-9]{4}$/);
  });

  it('gives up with the last slug when every attempt is taken', async () => {
    const person = await createTestUser({ name: 'Taken' });
    const original = Math.random;
    Math.random = () => 0;
    try {
      await createTestWorkspace({ name: "Taken's Workspace" });
      await createTestWorkspace({ name: 'x' }).then(async ({ workspace }) => {
        await adminDb.organization.update({
          where: { id: workspace.organizationId },
          data: { slug: 'taken-s-workspace-aaaa' },
        });
        await adminDb.workspace.update({
          where: { id: workspace.id },
          data: { slug: 'taken-s-workspace-aaaa' },
        });
      });
      await expect(
        workspacesService.ensureOwnOrganization({ userId: person.id, userName: person.name }),
      ).rejects.toThrow();
    } finally {
      Math.random = original;
    }
  });

  it('two at once leave exactly one org', async () => {
    const person = await createTestUser();
    const results = await Promise.all(
      Array.from({ length: 2 }, () =>
        workspacesService.ensureOwnOrganization({ userId: person.id, userName: person.name }),
      ),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await adminDb.organizationMembership.count({ where: { userId: person.id } })).toBe(1);
  });

  it('does not touch the existing repair, which still counts workspace memberships', async () => {
    const { user, organizationId } = await personWithOrg();
    await adminDb.organizationMembership.deleteMany({ where: { userId: user.id } });
    const before = await adminDb.workspace.count();
    await workspacesService.ensureDefaultWorkspace({ userId: user.id, userName: user.name });
    expect(await adminDb.workspace.count()).toBe(before);
    expect(organizationId).toBeTruthy();
  });
});
