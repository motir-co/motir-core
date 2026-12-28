// MOTIR-13614 — the member gate behind the host contract: what the edge's one call answers
// when it carries a visitor's pass or admission, and that nobody else can use either.
// Real Postgres, read as the runtime role. The hosting target is the one stand-in, so a
// test can see that it was never asked.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resolveApplicationTarget = vi.hoisted(() => vi.fn());
vi.mock('@/lib/publicAddresses/applicationTarget', () => ({ resolveApplicationTarget }));

import { GET as resolveRoute } from '@/app/api/public/hosts/[host]/route';
import { publicHostResolutionSchema } from '@/lib/api/public/openapi/schemas';
import { db } from '@/lib/db';
import { mintAppAdmission } from '@/lib/hosting/appGate';
import { mintGatePass } from '@/lib/preview/gate';
import { appGateService } from '@/lib/services/appGateService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { MOTIR_SITE, seedMotirSiteApp, type MotirSiteApp } from '../helpers/motirSiteApp';

const KEY = 'test-gate-signing-key';
const KEY_ENV = 'MOTIR_HOSTING_GATE_SIGNING_KEY';
const EDGE_TOKEN = 'edge-contract-token-for-tests';
const DOMAIN = 'shop.acme.example';
const UPSTREAM = {
  origin: 'https://mh-shop.fly.dev',
  appRef: 'mh-shop',
  credential: 'origin_secret',
} as const;

let app: MotirSiteApp;
const named = () => ({
  workspace: { name: 'acme' },
  application: { id: app.applicationId, slug: 'shop' },
});
const membersOnly = (gateApplies = true) => ({
  kind: 'members_only_application',
  ...named(),
  opensAt: app.appHost,
  gateApplies,
});
const served = () => ({ kind: 'application', ...named(), upstream: UPSTREAM });

const admissionFor = (host: string, returnPath = '/orders?page=2', now = new Date()) =>
  mintAppAdmission({ host, sub: app.ownerId, returnPath }, KEY, now).token;
const passFor = (host: string, now = new Date()) =>
  mintGatePass(
    mintAppAdmission({ host, sub: app.ownerId, returnPath: '/' }, KEY).admission,
    KEY,
    now,
  );
const HOURS_9 = 9 * 60 * 60 * 1000;

/** The contract, asked as the edge does (or as `bearer`), with the visitor's gate state. */
async function ask(
  host: string,
  gate: { pass?: string; admission?: string } = {},
  bearer: string | null = EDGE_TOKEN,
) {
  const headers = new Headers();
  if (bearer) headers.set('authorization', `Bearer ${bearer}`);
  if (gate.pass !== undefined) headers.set('X-Motir-Gate-Pass', gate.pass);
  if (gate.admission !== undefined) headers.set('X-Motir-Gate-Admission', gate.admission);
  const res = await resolveRoute(
    new Request(`https://app.motir.co/api/public/hosts/${host}`, { headers }),
    { params: Promise.resolve({ host }) },
  );
  const body: unknown = await res.json();
  if (res.status === 200) expect(publicHostResolutionSchema.parse(body)).toEqual(body);
  return {
    status: res.status,
    body,
    cache: res.headers.get('cache-control'),
    vary: res.headers.get('vary'),
  };
}

const setAccess = (access: 'public' | 'members_only') =>
  adminDb.hostedApplication.update({ where: { id: app.applicationId }, data: { access } });

beforeEach(async () => {
  await truncateAuthTables();
  await adminDb.appGateAdmission.deleteMany();
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', MOTIR_SITE);
  vi.stubEnv('MOTIR_EDGE_CONTRACT_TOKEN', EDGE_TOKEN);
  vi.stubEnv(KEY_ENV, KEY);
  resolveApplicationTarget.mockReset().mockResolvedValue(UPSTREAM);
  app = await seedMotirSiteApp();
  const release = await adminDb.hostedRelease.create({
    data: {
      workspaceId: app.workspaceId,
      applicationId: app.applicationId,
      commitSha: 'a'.repeat(40),
      cause: 'merge',
      state: 'live',
    },
  });
  await adminDb.hostedApplication.update({
    where: { id: app.applicationId },
    data: { currentReleaseId: release.id },
  });
  await adminDb.publicAddress.create({
    data: {
      workspaceId: app.workspaceId,
      hostname: DOMAIN,
      kind: 'custom_domain',
      status: 'issued',
      applicationId: app.applicationId,
    },
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await adminDb.appGateAdmission.deleteMany();
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a members-only app at motir.site', () => {
  it('says the gate stands there, to anyone and to the edge, at both hosts', async () => {
    for (const host of [app.appHost, app.bareHost]) {
      for (const bearer of [null, EDGE_TOKEN]) {
        expect((await ask(host, {}, bearer)).body).toEqual(membersOnly());
      }
    }
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('is served, with its upstream, to a visitor whose pass is good for the host', async () => {
    for (const host of [app.appHost, app.bareHost]) {
      expect((await ask(host, { pass: passFor(host) })).body).toEqual(served());
    }
    expect(resolveApplicationTarget).toHaveBeenCalledTimes(2);
  });

  it('is not served for a pass that is anything else, and its target is never asked', async () => {
    const bad = {
      malformed: 'not-a-pass',
      tampered: `${passFor(app.appHost)}x`,
      'another host': passFor(app.bareHost),
      expired: passFor(app.appHost, new Date(Date.now() - HOURS_9)),
      'an admission': admissionFor(app.appHost),
    };
    for (const [name, pass] of Object.entries(bad)) {
      expect((await ask(app.appHost, { pass })).body, name).toEqual(membersOnly());
    }
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('exchanges an admission for a pass and the path, once, at both hosts', async () => {
    for (const host of [app.appHost, app.bareHost]) {
      const admission = admissionFor(host);
      const { body } = await ask(host, { admission });
      expect(body).toEqual({
        kind: 'gate_admitted',
        ...named(),
        gateCookie: expect.any(String),
        returnPath: '/orders?page=2',
      });
      // What it handed out is what the next request is let in with.
      const { gateCookie } = body as { gateCookie: string };
      expect((await ask(host, { pass: gateCookie })).body).toEqual(served());
      expect((await ask(host, { admission })).body).toEqual(membersOnly());
    }
  });

  it('refuses every other admission, handing out nothing', async () => {
    const bad = {
      malformed: 'nothing',
      tampered: `${admissionFor(app.appHost)}x`,
      'another host': admissionFor(app.bareHost),
      expired: admissionFor(app.appHost, '/', new Date(Date.now() - 61_000)),
      'a pass': passFor(app.appHost),
    };
    for (const [name, admission] of Object.entries(bad)) {
      expect((await ask(app.appHost, { admission })).body, name).toEqual(membersOnly());
    }
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
    expect(await adminDb.appGateAdmission.count()).toBe(0);
  });

  it('reads the admission and not the pass when both are sent', async () => {
    const verifyPass = vi.spyOn(appGateService, 'verifyPass');
    const pass = passFor(app.appHost);
    const good = await ask(app.appHost, { pass, admission: admissionFor(app.appHost) });
    expect(good.body).toMatchObject({ kind: 'gate_admitted' });
    expect((await ask(app.appHost, { pass, admission: 'bad' })).body).toEqual(membersOnly());
    expect(verifyPass).not.toHaveBeenCalled();
  });

  it('stays shut, with a 200, on a deployment with no signing key', async () => {
    const pass = passFor(app.appHost);
    const admission = admissionFor(app.appHost);
    vi.stubEnv(KEY_ENV, '');
    for (const gate of [{ pass }, { admission }]) {
      expect(await ask(app.appHost, gate)).toMatchObject({ status: 200, body: membersOnly() });
    }
  });

  it('answers as with no application when the target no longer serves it', async () => {
    resolveApplicationTarget.mockResolvedValue(null);
    expect((await ask(app.appHost, { pass: passFor(app.appHost) })).body).toMatchObject({
      kind: 'no_application',
    });
  });
});

describe('who and what the gate is not for', () => {
  /** Fails the test if the gate is asked anything at all. */
  const watchGate = () => [
    vi.spyOn(appGateService, 'verifyPass'),
    vi.spyOn(appGateService, 'consumeAdmission'),
  ];

  it.each([
    ['nobody', null],
    ['a stranger', 'not-the-token'],
  ])('a call from %s carrying either header is as one carrying neither', async (_name, bearer) => {
    const gate = watchGate();
    const plain = await ask(app.appHost, {}, bearer);
    expect(plain.body).toEqual(membersOnly());
    expect(await ask(app.appHost, { pass: passFor(app.appHost) }, bearer)).toEqual(plain);
    expect(await ask(app.appHost, { admission: admissionFor(app.appHost) }, bearer)).toEqual(plain);
    for (const spy of gate) expect(spy).not.toHaveBeenCalled();
  });

  it('a customer domain: never admitted, whatever is presented', async () => {
    const gate = watchGate();
    for (const presented of [
      {},
      { pass: passFor(DOMAIN) },
      { pass: passFor(app.appHost) },
      { admission: admissionFor(DOMAIN) },
    ]) {
      expect((await ask(DOMAIN, presented)).body).toEqual(membersOnly(false));
    }
    for (const spy of gate) expect(spy).not.toHaveBeenCalled();
    expect(resolveApplicationTarget).not.toHaveBeenCalled();
  });

  it('a public app: served as ever, and the gate is not asked', async () => {
    await setAccess('public');
    const gate = watchGate();
    for (const presented of [{}, { pass: 'bad' }, { admission: admissionFor(app.appHost) }]) {
      expect((await ask(app.appHost, presented)).body).toEqual(served());
    }
    for (const spy of gate) expect(spy).not.toHaveBeenCalled();
  });

  it('an app with no release, and a host that names nothing', async () => {
    const pass = passFor(app.appHost);
    await adminDb.hostedApplication.update({
      where: { id: app.applicationId },
      data: { currentReleaseId: null },
    });
    expect((await ask(app.appHost, { pass })).body).toMatchObject({ kind: 'no_application' });
    for (const host of [`nobody.${MOTIR_SITE}`, MOTIR_SITE]) {
      expect(await ask(host, { pass: passFor(host) })).toMatchObject({
        status: 404,
        cache: 'no-store',
      });
    }
    await adminDb.publicAddress.deleteMany({ where: { hostname: app.bareHost } });
    expect((await ask(app.appHost, { pass })).status).toBe(404);
  });

  it('an app taken down at its expiry, even for a member who was let in before', async () => {
    const claimedAt = new Date('2026-11-01T09:00:00.000Z');
    const expiresAt = new Date('2026-12-01T09:00:00.000Z');
    await adminDb.hostedApplication.update({
      where: { id: app.applicationId },
      data: { state: 'handed_over', currentReleaseId: null },
    });
    const { workspaceId, projectId, repositoryId, ownerId: userId } = app;
    const choice = await adminDb.onboardingChoice.create({
      data: { workspaceId, userId, ideaText: 'A shop', choice: 'build_directly' },
    });
    await adminDb.buildRecord.create({
      data: {
        choiceId: choice.id,
        workspaceId,
        projectId,
        repositoryId,
        userId,
        outcome: 'launched',
        claimedAt,
        expiresAt,
        expiredAt: expiresAt,
      },
    });
    const { body } = await ask(app.appHost, { pass: passFor(app.appHost) });
    expect(body).toMatchObject({ kind: 'expired_application', keptForHours: 720 });
    expect(body).not.toHaveProperty('upstream');
  });
});

describe('what may be cached', () => {
  const GATE_VARY = 'Authorization, X-Motir-Gate-Pass, X-Motir-Gate-Admission';

  it('the edge’s 200 is private, for 30 seconds, and varies on both gate headers', async () => {
    for (const presented of [{}, { pass: passFor(app.appHost) }, { admission: 'bad' }]) {
      expect(await ask(app.appHost, presented)).toMatchObject({
        cache: 'private, max-age=30',
        vary: GATE_VARY,
      });
    }
  });

  it('a minted pass is never cached', async () => {
    expect(await ask(app.appHost, { admission: admissionFor(app.appHost) })).toMatchObject({
      body: { kind: 'gate_admitted' },
      cache: 'private, no-store',
      vary: GATE_VARY,
    });
  });

  it('anyone else’s 200 is as it was', async () => {
    expect(await ask(app.appHost, { pass: 'x' }, null)).toMatchObject({
      cache: 'public, max-age=30',
      vary: 'Authorization',
    });
  });
});
