import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import {
  GATEWAY_SITE_CLIENT_SECRET_ENV,
  GATEWAY_SITE_ORIGIN_ENV,
} from '@/lib/oauth/gatewaySiteClient';
import { GET } from '@/app/api/gateway/account/route';
import { gatewayAccountService } from '@/lib/services/gatewayAccountService';
import { createTestUser } from '../fixtures/userFixtures';
import { createTestWorkspace } from '../fixtures/workspaceFixtures';
import { withTokenFor } from '../fixtures/apiV1Fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  configureGateway,
  gatewayRequest,
  seedOAuthClients,
  setGatewayEnv,
  storeGatewayToken,
} from '../helpers/gatewayTokens';

// GET /api/gateway/account (Story MOTIR-12632 · Subtask MOTIR-12642), through
// the real route handler and the real database: who signed in, every org they
// belong to, an org of their own when they belong to none, and the one refusal
// shape.

const URL_ = 'http://localhost:3000/api/gateway/account';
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

interface Account {
  person: { id: string; name: string; email: string; platformSuperadmin: boolean };
  organizations: Array<{
    id: string;
    name: string;
    role: string;
    canManageBilling: boolean;
    suspended: boolean;
  }>;
}

async function read(bearer?: string, init: RequestInit = {}) {
  const res = await GET(gatewayRequest(URL_, bearer, init));
  return { res, body: (await res.json()) as Account & { code?: string } };
}

describe('GET /api/gateway/account', () => {
  it('answers the person and every org, oldest membership first, never cached', async () => {
    const { workspace, owner } = await createTestWorkspace({ name: 'First Org' });
    const second = await createTestWorkspace({ name: 'Second Org' });
    const third = await createTestWorkspace({ name: 'Third Org' });
    await adminDb.organizationMembership.create({
      data: { organizationId: second.workspace.organizationId, userId: owner.id, role: 'admin' },
    });
    await adminDb.organizationMembership.create({
      data: { organizationId: third.workspace.organizationId, userId: owner.id, role: 'member' },
    });
    await adminDb.organization.update({
      where: { id: third.workspace.organizationId },
      data: { suspendedAt: new Date() },
    });

    const { res, body } = await read(await storeGatewayToken(owner.id));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(body.person).toEqual({
      id: owner.id,
      name: owner.name,
      email: owner.email,
      platformSuperadmin: false,
    });
    expect(body.organizations).toEqual([
      {
        id: workspace.organizationId,
        name: 'First Org',
        role: 'owner',
        canManageBilling: true,
        suspended: false,
      },
      {
        id: second.workspace.organizationId,
        name: 'Second Org',
        role: 'admin',
        canManageBilling: true,
        suspended: false,
      },
      {
        id: third.workspace.organizationId,
        name: 'Third Org',
        role: 'member',
        canManageBilling: false,
        suspended: true,
      },
    ]);
  });

  it('answers one 401 unauthorized for every unusable credential, with the bearer challenge', async () => {
    const { workspace, owner } = await createTestWorkspace();
    const pat = await withTokenFor(owner, workspace);
    const answers = new Set<string>();
    for (const init of [
      {},
      { headers: { authorization: 'Basic abc' } },
      { headers: { authorization: 'Bearer nope' } },
      { headers: { authorization: `Bearer ${pat.token}` } },
      { headers: { cookie: 'better-auth.session_token=abc.def' } },
    ] as RequestInit[]) {
      const res = await GET(new Request(URL_, init));
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      answers.add(await res.text());
    }
    expect([...answers]).toEqual([JSON.stringify({ code: 'unauthorized' })]);
  });

  it('a stored token stops working while the gateway is not configured', async () => {
    const user = await createTestUser();
    const bearer = await storeGatewayToken(user.id);
    setGatewayEnv(undefined, undefined);
    expect((await read(bearer)).res.status).toBe(401);
  });

  it('a suspended person is 403 account_suspended, and the same token works once lifted', async () => {
    const { owner } = await createTestWorkspace();
    const bearer = await storeGatewayToken(owner.id);
    await adminDb.user.update({ where: { id: owner.id }, data: { suspendedAt: new Date() } });
    const refused = await read(bearer);
    expect(refused.res.status).toBe(403);
    expect(refused.body).toEqual({ code: 'account_suspended' });
    expect(refused.res.headers.get('cache-control')).toBe('no-store');
    await adminDb.user.update({ where: { id: owner.id }, data: { suspendedAt: null } });
    expect((await read(bearer)).res.status).toBe(200);
  });
});

describe('person.platformSuperadmin', () => {
  it('is true for the superadmin role only', async () => {
    const { owner } = await createTestWorkspace();
    const bearer = await storeGatewayToken(owner.id);
    for (const [platformRole, expected] of [
      ['superadmin', true],
      ['operator', false],
      ['support', false],
      [null, false],
    ] as const) {
      await adminDb.user.update({ where: { id: owner.id }, data: { platformRole } });
      const { res, body } = await read(bearer);
      expect(res.status).toBe(200);
      expect(body.person.platformSuperadmin).toBe(expected);
    }
  });

  it('is false from the next call once the role is taken away, with the same token', async () => {
    const { owner } = await createTestWorkspace();
    await adminDb.user.update({ where: { id: owner.id }, data: { platformRole: 'superadmin' } });
    const bearer = await storeGatewayToken(owner.id);
    expect((await read(bearer)).body.person.platformSuperadmin).toBe(true);
    await adminDb.user.update({ where: { id: owner.id }, data: { platformRole: null } });
    expect((await read(bearer)).body.person.platformSuperadmin).toBe(false);
  });

  it('does not lift a refusal: a suspended superadmin and an unusable token stay refused', async () => {
    const { owner } = await createTestWorkspace();
    await adminDb.user.update({
      where: { id: owner.id },
      data: { platformRole: 'superadmin', suspendedAt: new Date() },
    });
    const suspended = await read(await storeGatewayToken(owner.id));
    expect(suspended.res.status).toBe(403);
    expect(suspended.body).toEqual({ code: 'account_suspended' });
    const unusable = await read('nope');
    expect(unusable.res.status).toBe(401);
    expect(unusable.body).toEqual({ code: 'unauthorized' });
  });
});

describe('a failure that is not a refusal', () => {
  it('is not turned into a 401 or 403: it propagates', async () => {
    const user = await createTestUser();
    const bearer = await storeGatewayToken(user.id);
    const spy = vi
      .spyOn(gatewayAccountService, 'readAccount')
      .mockRejectedValue(new Error('database unavailable'));
    try {
      await expect(GET(gatewayRequest(URL_, bearer))).rejects.toThrow('database unavailable');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a person who belongs to no org', () => {
  async function expectOneOwnOrg(userId: string, bearer: string) {
    const answers = await Promise.all([read(bearer), read(bearer)]);
    for (const { res, body } of answers) {
      expect(res.status).toBe(200);
      expect(body.organizations).toHaveLength(1);
      expect(body.organizations[0]).toMatchObject({ role: 'owner', canManageBilling: true });
    }
    expect(answers[0]!.body.organizations[0]!.id).toBe(answers[1]!.body.organizations[0]!.id);
    expect(await adminDb.organizationMembership.count({ where: { userId } })).toBe(1);
  }

  it('whose org was never created gets exactly one, also from two reads at once', async () => {
    const user = await createTestUser({ name: 'Lin' });
    expect(await adminDb.organizationMembership.count({ where: { userId: user.id } })).toBe(0);
    await expectOneOwnOrg(user.id, await storeGatewayToken(user.id));
    const org = await adminDb.organizationMembership.findFirst({
      where: { userId: user.id },
      include: { organization: true },
    });
    expect(org?.organization.name).toBe("Lin's Workspace");
    expect(org?.organization.contentLanguage).toBe('en');
  });

  it('removed from their last org, with the old workspace membership still stored, gets one', async () => {
    const { owner } = await createTestWorkspace();
    await adminDb.organizationMembership.deleteMany({ where: { userId: owner.id } });
    expect(await adminDb.workspaceMembership.count({ where: { userId: owner.id } })).toBe(1);
    await expectOneOwnOrg(owner.id, await storeGatewayToken(owner.id));
  });

  it('a person in any org, a suspended one included, keeps exactly the orgs they had', async () => {
    const { workspace, owner } = await createTestWorkspace();
    await adminDb.organization.update({
      where: { id: workspace.organizationId },
      data: { suspendedAt: new Date() },
    });
    const { body } = await read(await storeGatewayToken(owner.id));
    expect(body.organizations.map((o) => o.id)).toEqual([workspace.organizationId]);
    expect(await adminDb.organizationMembership.count({ where: { userId: owner.id } })).toBe(1);
  });
});
