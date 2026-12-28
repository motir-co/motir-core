// MOTIR-13613 — who the app gate lets in, against real Postgres read as the runtime role,
// so the row-level policies decide what each read can see.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { APP_AUTH_PATH, mintAppAdmission } from '@/lib/hosting/appGate';
import { GATE_COOKIE_MAX_AGE_SECONDS, mintGatePass, verifyGatePass } from '@/lib/preview/gate';
import { appGateService } from '@/lib/services/appGateService';
import { workspacesService } from '@/lib/services/workspacesService';
import { createTestUser } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { MOTIR_SITE, seedMotirSiteApp } from '../helpers/motirSiteApp';

const KEY = 'test-gate-signing-key';
const KEY_ENV = 'MOTIR_HOSTING_GATE_SIGNING_KEY';
const HOST = `shop--acme.${MOTIR_SITE}`;
const REFUSED = { admitted: false };

beforeEach(async () => {
  await truncateAuthTables();
  // A table no tenant owns, so the truncate above does not reach it.
  await adminDb.appGateAdmission.deleteMany();
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', MOTIR_SITE);
  vi.stubEnv(KEY_ENV, KEY);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await adminDb.appGateAdmission.deleteMany();
  await db.$disconnect();
  await adminDb.$disconnect();
});

const admit = (userId: string, host: string, returnPath = '/') =>
  appGateService.admit({ userId, host, returnPath });
async function memberOf(workspaceId: string) {
  const user = await createTestUser();
  await workspacesService.addMember({ userId: user.id, workspaceId });
  return user.id;
}
const mint = (returnPath = '/', now = new Date()) =>
  mintAppAdmission({ host: HOST, sub: 'user-1', returnPath }, KEY, now);
const consumed = () => adminDb.appGateAdmission.findMany();

describe('admit — a member of the workspace that owns the app', () => {
  it.each(['members', 'workspace', 'public'] as const)(
    'is let in at both hosts, never having been added to a project open to %s',
    async (projectMode) => {
      const app = await seedMotirSiteApp({ projectMode });
      const member = await memberOf(app.workspaceId);
      expect(await adminDb.projectMembership.count({ where: { userId: member } })).toBe(0);
      for (const host of [app.appHost, app.bareHost]) {
        const result = await admit(member, host, '/orders?page=2');
        if (!result.admitted) throw new Error(`refused at ${host}`);
        const url = new URL(result.url);
        expect(url.origin + url.pathname).toBe(`https://${host}${APP_AUTH_PATH}`);
        // The token is all the app host is handed, and it is good at that host, once.
        expect([...url.searchParams.keys()]).toEqual(['token']);
        const token = url.searchParams.get('token');
        const other = host === app.appHost ? app.bareHost : app.appHost;
        expect(await appGateService.consumeAdmission(token, other)).toMatchObject({
          refusal: 'other_host',
        });
        expect(await appGateService.consumeAdmission(token, host)).toMatchObject({
          ok: true,
          returnPath: '/orders?page=2',
        });
      }
    },
  );

  it('reads the host as the contract does: any case, with a port', async () => {
    const app = await seedMotirSiteApp();
    const result = await admit(app.ownerId, `Shop--ACME.${MOTIR_SITE}:443`);
    expect(result).toMatchObject({ admitted: true });
  });

  it('reduces a return path that would leave the app to its root', async () => {
    const app = await seedMotirSiteApp();
    const result = await admit(app.ownerId, app.appHost, '//evil.example');
    if (!result.admitted) throw new Error('refused');
    const token = new URL(result.url).searchParams.get('token');
    expect(await appGateService.consumeAdmission(token, app.appHost)).toMatchObject({
      returnPath: '/',
    });
  });

  it('says it is not configured rather than letting anyone in with no signing key', async () => {
    const app = await seedMotirSiteApp();
    vi.stubEnv(KEY_ENV, '');
    await expect(admit(app.ownerId, app.appHost)).rejects.toThrow(KEY_ENV);
  });
});

describe('admit — refused, always the same way', () => {
  it('a signed-in person who belongs to another workspace, or to none', async () => {
    const app = await seedMotirSiteApp();
    const other = await seedMotirSiteApp({ label: 'globex' });
    const stranger = await createTestUser();
    for (const userId of [other.ownerId, stranger.id]) {
      expect(await admit(userId, app.appHost)).toEqual(REFUSED);
      expect(await admit(userId, app.bareHost)).toEqual(REFUSED);
    }
  });

  it('a host that names no application', async () => {
    const app = await seedMotirSiteApp({ defaultApplication: false });
    for (const host of [
      `nothing--acme.${MOTIR_SITE}`,
      `unknown.${MOTIR_SITE}`,
      // The label is held, and the workspace names no default application.
      app.bareHost,
      `a.${app.bareHost}`,
      MOTIR_SITE,
      'shop--acme.example.com',
      `https://${app.appHost}/`,
      '',
    ]) {
      expect(await admit(app.ownerId, host), host).toEqual(REFUSED);
    }
  });

  it('an app whose workspace released or renamed the label', async () => {
    const app = await seedMotirSiteApp();
    const where = { hostname: app.bareHost };
    await adminDb.publicAddress.update({ where, data: { hostname: `renamed.${MOTIR_SITE}` } });
    expect(await admit(app.ownerId, app.appHost)).toEqual(REFUSED);
    await adminDb.publicAddress.deleteMany({ where: { workspaceId: app.workspaceId } });
    expect(await admit(app.ownerId, app.appHost)).toEqual(REFUSED);
    expect(await admit(app.ownerId, app.bareHost)).toEqual(REFUSED);
  });

  it('a customer domain bound to the app', async () => {
    const app = await seedMotirSiteApp();
    await adminDb.publicAddress.create({
      data: {
        workspaceId: app.workspaceId,
        hostname: 'shop.acme.example',
        kind: 'custom_domain',
        status: 'issued',
        applicationId: app.applicationId,
      },
    });
    expect(await admit(app.ownerId, 'shop.acme.example')).toEqual(REFUSED);
  });

  it('every host, on a deployment with no tenant domain', async () => {
    const app = await seedMotirSiteApp();
    vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', '');
    expect(await admit(app.ownerId, app.appHost)).toEqual(REFUSED);
  });
});

describe('consumeAdmission', () => {
  it('answers the gate cookie and the signed path, and records the id once', async () => {
    const now = new Date();
    const { token, admission } = mint('/orders', now);
    expect(await appGateService.consumeAdmission(token, HOST, now)).toEqual({
      ok: true,
      cookie: mintGatePass(admission, KEY, now),
      returnPath: '/orders',
    });
    expect(await consumed()).toMatchObject([
      { jti: admission.jti, host: HOST, expiresAt: new Date(admission.exp) },
    ]);
  });

  it('works once', async () => {
    const { token } = mint();
    expect((await appGateService.consumeAdmission(token, HOST)).ok).toBe(true);
    expect(await appGateService.consumeAdmission(token, HOST)).toEqual({
      ok: false,
      refusal: 'consumed',
    });
  });

  it('has one winner when two uses race', async () => {
    const { token } = mint();
    const answers = await Promise.all([
      appGateService.consumeAdmission(token, HOST),
      appGateService.consumeAdmission(token, HOST),
    ]);
    expect(answers.map((a) => a.ok).sort()).toEqual([false, true]);
    expect(await consumed()).toHaveLength(1);
  });

  it('records nothing for an admission it refuses', async () => {
    const old = mint('/', new Date(Date.now() - 61_000));
    for (const [token, refusal] of [
      [old.token, 'expired'],
      [`${mint().token}x`, 'tampered'],
      [null, 'malformed'],
    ] as const) {
      expect(await appGateService.consumeAdmission(token, HOST)).toEqual({ ok: false, refusal });
    }
    expect(await consumed()).toEqual([]);
  });

  it('clears the records whose admission has expired', async () => {
    const past = new Date(Date.now() - 1000);
    await adminDb.appGateAdmission.create({ data: { jti: 'old', host: HOST, expiresAt: past } });
    const { token, admission } = mint();
    await appGateService.consumeAdmission(token, HOST);
    expect((await consumed()).map((row) => row.jti)).toEqual([admission.jti]);
  });

  it('refuses every admission with no signing key', async () => {
    const { token } = mint();
    vi.stubEnv(KEY_ENV, '');
    expect(await appGateService.consumeAdmission(token, HOST)).toEqual({
      ok: false,
      refusal: 'tampered',
    });
    expect(await consumed()).toEqual([]);
  });
});

describe('verifyPass', () => {
  const now = new Date();
  const cookie = mintGatePass(mint('/', now).admission, KEY, now);

  it('answers the pass for its own host until it expires', () => {
    const pass = appGateService.verifyPass(cookie, HOST, now);
    expect(pass).toEqual(verifyGatePass(cookie, HOST, KEY, now));
    expect(pass).toMatchObject({ host: HOST, sub: 'user-1' });
    const end = new Date(now.getTime() + GATE_COOKIE_MAX_AGE_SECONDS * 1000);
    expect(appGateService.verifyPass(cookie, HOST, end)).toBeNull();
  });

  it.each([
    ['no cookie', null, HOST],
    ['another host', cookie, `other--acme.${MOTIR_SITE}`],
    ['an altered cookie', `${cookie}x`, HOST],
  ])('answers null for %s', (_name, value, host) => {
    expect(appGateService.verifyPass(value, host)).toBeNull();
  });

  it('answers null with no signing key', () => {
    vi.stubEnv(KEY_ENV, '');
    expect(appGateService.verifyPass(cookie, HOST)).toBeNull();
  });
});
