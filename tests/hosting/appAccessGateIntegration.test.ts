import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceContext } from '@/lib/workspaces';

// THE STORY'S INTEGRATION GATE (Story MOTIR-9817 · Subtask MOTIR-13616): who may open a
// directly built app, driven through the real door, admission table, host contract route
// and access route over real Postgres. Rows are written as the owner role and read by the
// services as the runtime role, so the row-level policies run on every query. The deploy
// port is the shipped in-process fake.
//
// The one stand-in is the session: a test has no cookies, so `getWorkspaceContext` answers
// whoever the case signed in. The edge's half is `appAccessEdgeIntegration.test.ts`.

const session = { current: null as WorkspaceContext | null };
vi.mock('@/lib/workspaces', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workspaces')>();
  return { ...actual, getWorkspaceContext: async () => session.current };
});

const { GET: hostContract } = await import('@/app/api/public/hosts/[host]/route');
const { GET: readAccess, PUT: writeAccess } =
  await import('@/app/api/projects/[key]/repositories/[rowId]/production/access/route');
const { db } = await import('@/lib/db');
const { mintAppAdmission } = await import('@/lib/hosting/appGate');
const { resetHostingFakes } = await import('@/lib/orchestrator/hosting');
const { GATE_COOKIE_MAX_AGE_SECONDS, mintGatePass, verifyGatePass } =
  await import('@/lib/preview/gate');
const { applicationAccessOf } = await import('@/lib/publicAddresses/applicationAccess');
const { HOST_CONTRACT_MAX_AGE_SECONDS } = await import('@/lib/publicAddresses/hostContractCache');
const { hostedApplicationRepository } =
  await import('@/lib/repositories/hostedApplicationRepository');
const { appGateService } = await import('@/lib/services/appGateService');
const { previewGateService, resetPreviewRouteCache } =
  await import('@/lib/services/previewGateService');
const { workspacesService } = await import('@/lib/services/workspacesService');
const { withSystemContext, withWorkspaceServiceContext } = await import('@/lib/workspaces/context');
const { createTestUser } = await import('../fixtures');
const { adminDb } = await import('../helpers/adminDb');
const { truncateAuthTables } = await import('../helpers/db');
const { seedMotirRepository } = await import('../helpers/motirRepository');
const { MOTIR_SITE, bindCustomerDomain, releaseMotirSiteApp, seedMotirSiteApp } =
  await import('../helpers/motirSiteApp');
const { PREVIEW_HOST, makePreviewGateFixture } = await import('../helpers/previewGateFixture');

const KEY = 'test-gate-signing-key';
const EDGE_TOKEN = 'edge-contract-token-for-tests';
const DOMAIN = 'shop.acme.example';
const MINUTE = 60_000;

/** The tables no tenant owns, which the shared truncate does not reach. */
async function clearAdmissions() {
  await adminDb.appGateAdmission.deleteMany();
  await adminDb.previewGateAdmission.deleteMany();
}

beforeEach(async () => {
  await truncateAuthTables();
  await clearAdmissions();
  resetHostingFakes();
  resetPreviewRouteCache();
  session.current = null;
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_BASE_URL', 'https://app.motir.co');
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', MOTIR_SITE);
  vi.stubEnv('MOTIR_PREVIEW_DOMAIN', `preview.${MOTIR_SITE}`);
  vi.stubEnv('MOTIR_EDGE_CONTRACT_TOKEN', EDGE_TOKEN);
  vi.stubEnv('MOTIR_HOSTING_GATE_SIGNING_KEY', KEY);
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await clearAdmissions();
  await db.$disconnect();
  await adminDb.$disconnect();
});

type App = Awaited<ReturnType<typeof seedMotirSiteApp>>;

/** A person who belongs to the workspace and was added to no project in it. */
async function memberOf(app: App): Promise<string> {
  const user = await createTestUser();
  await workspacesService.addMember({ userId: user.id, workspaceId: app.workspaceId });
  return user.id;
}

/** The door's decision, and the admission it handed over when it let them in. */
async function door(userId: string, host: string, returnPath = '/') {
  const result = await appGateService.admit({ userId, host, returnPath });
  return result.admitted ? new URL(result.url).searchParams.get('token')! : null;
}

const mint = (host: string, now = new Date(), returnPath = '/') =>
  mintAppAdmission({ host, sub: 'someone', returnPath }, KEY, now);
const passFor = (host: string, now = new Date()) =>
  mintGatePass(mint(host, now).admission, KEY, now);

/** The host contract, asked as the edge does unless `anonymous`. */
async function ask(
  host: string,
  gate: { pass?: string; admission?: string; anonymous?: boolean } = {},
) {
  const headers = new Headers();
  if (!gate.anonymous) headers.set('authorization', `Bearer ${EDGE_TOKEN}`);
  if (gate.pass) headers.set('X-Motir-Gate-Pass', gate.pass);
  if (gate.admission) headers.set('X-Motir-Gate-Admission', gate.admission);
  const res = await hostContract(
    new Request(`https://app.motir.co/api/public/hosts/${host}`, { headers }),
    { params: Promise.resolve({ host }) },
  );
  return { status: res.status, headers: res.headers, body: await res.json() };
}

const setStored = (app: App, access: 'public' | 'members_only') =>
  adminDb.hostedApplication.update({ where: { id: app.applicationId }, data: { access } });
const storedAccess = async (app: App) =>
  (await adminDb.hostedApplication.findUniqueOrThrow({ where: { id: app.applicationId } })).access;

const named = (app: App) => ({
  workspace: { name: 'acme' },
  application: { id: app.applicationId, slug: 'shop' },
});
const membersOnly = (app: App, gateApplies = true) => ({
  kind: 'members_only_application',
  ...named(app),
  opensAt: app.appHost,
  gateApplies,
});

describe('a new application', () => {
  it.each(['internal_tool', 'mvp', 'planned_product', null] as const)(
    'starts members only when its repository records the use case %s',
    async (hostingUseCase) => {
      const seeded = await seedMotirSiteApp();
      const { workspaceId, projectId } = seeded;
      const repository = await seedMotirRepository({ workspaceId, projectId });
      await adminDb.projectRepo.update({ where: { id: repository.id }, data: { hostingUseCase } });

      const id = await withWorkspaceServiceContext(workspaceId, (tx) =>
        hostedApplicationRepository.insertIfAbsent(
          {
            workspaceId,
            projectId,
            projectRepositoryId: repository.id,
            target: 'fly',
            slug: 'new-app',
            productionAddress: `new-app--acme.${MOTIR_SITE}`,
            idleMode: 'always_on',
            idleSeconds: null,
          },
          tx,
        ),
      );

      const row = await withSystemContext((tx) =>
        hostedApplicationRepository.findForHostContract(id!, tx),
      );
      expect(row!.access).toBe('members_only');
      expect(applicationAccessOf(row!.access)).toBe('members_only');
    },
  );

  it('reads as public only when `public` is what is stored', () => {
    expect(applicationAccessOf('public')).toBe('public');
    for (const stored of [null, undefined, 'PUBLIC', 'everyone']) {
      expect(applicationAccessOf(stored)).toBe('members_only');
    }
  });
});

describe('the door', () => {
  it('lets in a workspace member who was never added to a members-only project', async () => {
    const app = await seedMotirSiteApp({ projectMode: 'members' });
    const member = await memberOf(app);
    expect(await adminDb.projectMembership.count({ where: { userId: member } })).toBe(0);

    const token = await door(member, app.appHost, '/orders?page=2');
    // Handing one over records nothing; using it does.
    expect(await adminDb.appGateAdmission.count()).toBe(0);
    expect(await appGateService.consumeAdmission(token, app.bareHost)).toMatchObject({
      refusal: 'other_host',
    });
    expect(await appGateService.consumeAdmission(token, app.appHost)).toMatchObject({
      ok: true,
      returnPath: '/orders?page=2',
    });
  });

  it('refuses a signed-in person who does not belong to the workspace', async () => {
    const app = await seedMotirSiteApp();
    const other = await seedMotirSiteApp({ label: 'globex' });
    for (const userId of [(await createTestUser()).id, other.ownerId]) {
      expect(await door(userId, app.appHost)).toBeNull();
    }
    expect(await adminDb.appGateAdmission.count()).toBe(0);
  });

  it('refuses an unknown host, a released label and a customer domain alike', async () => {
    const app = await seedMotirSiteApp();
    await bindCustomerDomain(app, DOMAIN);
    const refuse = (host: string) =>
      appGateService.admit({ userId: app.ownerId, host, returnPath: '/' });
    const refusals = [await refuse(`nobody--acme.${MOTIR_SITE}`), await refuse(DOMAIN)];
    await adminDb.publicAddress.deleteMany({ where: { hostname: app.bareHost } });
    refusals.push(await refuse(app.appHost));
    expect(refusals).toEqual(Array(3).fill({ admitted: false }));
    expect(await adminDb.appGateAdmission.count()).toBe(0);
  });
});

describe('an admission', () => {
  const HOST = `shop--acme.${MOTIR_SITE}`;

  it('is worth one gate cookie, once', async () => {
    const { token, admission } = mint(HOST, new Date(), '/orders');
    const first = await appGateService.consumeAdmission(token, HOST);
    if (!first.ok) throw new Error(first.refusal);
    expect(verifyGatePass(first.cookie, HOST, KEY)).toMatchObject({ host: HOST });
    expect(first.returnPath).toBe('/orders');

    expect(await appGateService.consumeAdmission(token, HOST)).toEqual({
      ok: false,
      refusal: 'consumed',
    });
    const rows = await adminDb.appGateAdmission.findMany();
    expect(rows.map(({ jti, host }) => ({ jti, host }))).toEqual([
      { jti: admission.jti, host: HOST },
    ]);
  });

  it('is refused for another host, after its minute and once altered, using nothing up', async () => {
    const { token } = mint(HOST);
    const old = mint(HOST, new Date(Date.now() - MINUTE - 1)).token;
    for (const [presented, host, refusal] of [
      [token, `other--acme.${MOTIR_SITE}`, 'other_host'],
      [old, HOST, 'expired'],
      [`${token}x`, HOST, 'tampered'],
    ] as const) {
      expect(await appGateService.consumeAdmission(presented, host)).toEqual({
        ok: false,
        refusal,
      });
    }
    expect(await adminDb.appGateAdmission.count()).toBe(0);
  });

  it('has one winner when two uses race, and clears the expired ones as it goes', async () => {
    const expiresAt = new Date(Date.now() - MINUTE);
    await adminDb.appGateAdmission.createMany({
      data: ['old-1', 'old-2'].map((jti) => ({ jti, host: HOST, expiresAt })),
    });
    const { token, admission } = mint(HOST);
    const answers = await Promise.all([
      appGateService.consumeAdmission(token, HOST),
      appGateService.consumeAdmission(token, HOST),
    ]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    const rows = await adminDb.appGateAdmission.findMany();
    expect(rows.map((row) => row.jti)).toEqual([admission.jti]);
  });
});

describe('the host contract', () => {
  it('serves a members-only app to a visitor whose pass is good for the host', async () => {
    const app = await seedMotirSiteApp();
    const upstream = await releaseMotirSiteApp(app);
    expect((await ask(app.appHost, { pass: passFor(app.appHost) })).body).toEqual({
      kind: 'application',
      ...named(app),
      upstream,
    });
  });

  it('serves it to nobody else', async () => {
    const app = await seedMotirSiteApp();
    await releaseMotirSiteApp(app);
    const expired = new Date(Date.now() - GATE_COOKIE_MAX_AGE_SECONDS * 1000);
    for (const gate of [
      { anonymous: true },
      { anonymous: true, pass: passFor(app.appHost) },
      {},
      { pass: 'not-a-pass' },
      { pass: passFor(app.bareHost) },
      { pass: passFor(app.appHost, expired) },
    ]) {
      expect((await ask(app.appHost, gate)).body).toEqual(membersOnly(app));
    }
  });

  it('never serves it at a customer domain, where there is no gate', async () => {
    const app = await seedMotirSiteApp();
    await releaseMotirSiteApp(app);
    await bindCustomerDomain(app, DOMAIN);
    for (const gate of [
      { anonymous: true },
      {},
      { pass: passFor(DOMAIN) },
      { admission: mint(DOMAIN).token },
    ]) {
      expect((await ask(DOMAIN, gate)).body).toEqual(membersOnly(app, false));
    }
  });

  it('serves a public app with the gate never asked', async () => {
    const app = await seedMotirSiteApp();
    const upstream = await releaseMotirSiteApp(app);
    await setStored(app, 'public');
    const verify = vi.spyOn(appGateService, 'verifyPass');
    expect((await ask(app.appHost)).body).toMatchObject({ kind: 'application', upstream });
    const anonymous = (await ask(app.appHost, { anonymous: true })).body;
    expect(anonymous).toEqual({ kind: 'application', ...named(app) });
    expect(verify).not.toHaveBeenCalled();
  });

  it('exchanges the door’s admission for the cookie that opens the app', async () => {
    const app = await seedMotirSiteApp();
    await releaseMotirSiteApp(app);
    const admission = (await door(await memberOf(app), app.appHost, '/orders?page=2'))!;
    const { body } = await ask(app.appHost, { admission });
    expect(body).toEqual({
      kind: 'gate_admitted',
      ...named(app),
      gateCookie: expect.any(String),
      returnPath: '/orders?page=2',
    });
    const opened = await ask(app.appHost, { pass: body.gateCookie });
    expect(opened.body).toMatchObject({ kind: 'application' });

    for (const refused of [
      admission,
      mint(app.bareHost).token,
      mint(app.appHost, new Date(Date.now() - MINUTE - 1)).token,
      `${mint(app.appHost).token}x`,
    ]) {
      expect((await ask(app.appHost, { admission: refused })).body).toEqual(membersOnly(app));
    }
  });

  it('keeps one visitor’s answer from another, for no longer than before', async () => {
    const app = await seedMotirSiteApp();
    await releaseMotirSiteApp(app);
    expect(HOST_CONTRACT_MAX_AGE_SECONDS).toBe(30);
    const opened = await ask(app.appHost, { pass: passFor(app.appHost) });
    const refused = await ask(app.appHost, { pass: 'not-a-pass' });
    for (const { headers } of [opened, refused]) {
      expect(headers.get('cache-control')).toBe(
        `private, max-age=${HOST_CONTRACT_MAX_AGE_SECONDS}`,
      );
      expect(headers.get('vary')).toBe('Authorization, X-Motir-Gate-Pass, X-Motir-Gate-Admission');
    }
    const minted = await ask(app.appHost, { admission: mint(app.appHost).token });
    expect(minted.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('the administrator’s switch', () => {
  const route = (app: App) => ({
    params: Promise.resolve({ key: 'SHOP', rowId: app.repositoryId }),
  });
  const url = 'https://app.motir.co/api/projects/SHOP/repositories/x/production/access';
  const put = (app: App, access: string) =>
    writeAccess(new Request(url, { method: 'PUT', body: JSON.stringify({ access }) }), route(app));

  it('is refused to someone who can only browse the project, storing nothing', async () => {
    const app = await seedMotirSiteApp({ projectMode: 'workspace' });
    session.current = { userId: await memberOf(app), workspaceId: app.workspaceId };
    const read = await readAccess(new Request(url), route(app));
    expect(await read.json()).toEqual({ access: 'members_only', editable: false });

    const refused = await put(app, 'public');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: { code: 'application_access_not_permitted' },
    });
    expect(await storedAccess(app)).toBe('members_only');
  });

  it('is what the next visitor meets, both ways, with nothing redeployed', async () => {
    const app = await seedMotirSiteApp();
    const upstream = await releaseMotirSiteApp(app);
    session.current = { userId: app.ownerId, workspaceId: app.workspaceId };

    expect(await (await put(app, 'public')).json()).toEqual({ access: 'public', editable: true });
    expect(await storedAccess(app)).toBe('public');
    expect((await ask(app.appHost)).body).toEqual({ kind: 'application', ...named(app), upstream });

    expect((await put(app, 'members_only')).status).toBe(200);
    expect(await storedAccess(app)).toBe('members_only');
    expect((await ask(app.appHost)).body).toEqual(membersOnly(app));
    expect(await adminDb.hostedRelease.count()).toBe(1);
  });
});

describe('a pull request’s preview', () => {
  it('stays behind its own gate when its repository’s app is public', async () => {
    const preview = await makePreviewGateFixture();
    const { workspaceId, projectId, ownerId } = preview.fx;
    const appHost = `portal--acme.${MOTIR_SITE}`;
    await adminDb.publicAddress.create({
      data: {
        workspaceId,
        hostname: `acme.${MOTIR_SITE}`,
        kind: 'workspace_subdomain',
        status: 'active',
      },
    });
    await adminDb.hostedApplication.create({
      data: {
        workspaceId,
        projectId,
        projectRepositoryId: preview.projectRepoId,
        target: 'fly',
        slug: 'portal',
        productionAddress: appHost,
        access: 'public',
      },
    });

    const admit = (userId: string, host: string) =>
      previewGateService.admit({ userId, host, returnPath: '/' });
    expect(await admit((await createTestUser()).id, PREVIEW_HOST)).toEqual({ admitted: false });
    // Each gate knows its own hosts only.
    expect(await admit(ownerId, appHost)).toEqual({ admitted: false });
    expect(await door(ownerId, PREVIEW_HOST)).toBeNull();

    const admitted = await admit(ownerId, PREVIEW_HOST);
    if (!admitted.admitted) throw new Error('the preview refused its owner');
    const token = new URL(admitted.url).searchParams.get('token')!;
    // …and takes its own admissions only.
    expect(await appGateService.consumeAdmission(token, PREVIEW_HOST)).toMatchObject({
      ok: false,
    });
    expect(await previewGateService.consumeAdmission(token, PREVIEW_HOST)).toMatchObject({
      ok: true,
    });
    expect(await previewGateService.consumeAdmission(token, PREVIEW_HOST)).toMatchObject({
      ok: false,
    });
  });
});
