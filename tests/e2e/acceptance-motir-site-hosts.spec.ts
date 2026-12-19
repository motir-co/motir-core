import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from './_helpers/acceptance-video';
import { resetDatabase, adminDb } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { E2E_EDGE_CONTRACT_TOKEN } from './_helpers/edge-contract-token';
import { previewHostingFake } from './_helpers/preview-hosting';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { projectsService } from '@/lib/services/projectsService';
import { projectAccessData } from '@/tests/helpers/projectAccess';
import { seedMotirRepository } from '@/tests/helpers/motirRepository';
import { setWorkspaceRoleFor } from '@/tests/helpers/workspaceRoleFixtures';

/*
 * THE HOST CONTRACT'S motir.site WALK, ON THE MERGED STACK
 * (Story MOTIR-11284 · Subtask MOTIR-12979).
 *
 * Every answer here is read from an HTTP response of the running app server —
 * `GET /api/public/hosts/<host>` — never from the resolver called in-process.
 * That is what this spec sees that the integration gate beneath it cannot: the
 * route's own host decoding, its edge-bearer check, its 404 mapping and the
 * server process's configured base domain, all as they run.
 *
 * ── WHY THE ACCEPTANCE LANE ────────────────────────────────────────────────
 * The contract is cloud-only; the main lane runs cloud-off, where every host
 * answers 404. This lane runs cloud-on, and its base domain is `motir.e2e`
 * (`MOTIR_PUBLIC_TENANT_DOMAIN`) rather than the literal `motir.site`, which is
 * production's configured value: the host shapes `<label>.<base>` and
 * `<slug>--<label>.<base>` hang off the one base-domain reader, and one lane
 * server holds one base.
 *
 * ── HOW THE STATES ARE ARRANGED ────────────────────────────────────────────
 * Rows are seeded with the admin client, as the shipped address specs do. The
 * application's production release is arranged in the lane's fake hosting port
 * through its own controls (the store file the webServer reads), so the
 * credentialed answer carries the `upstream` the upstream seam describes; what
 * is asserted is that answer, not that a release is reachable over the network.
 * The access setting is switched through its own route, as a project
 * administrator does. The edge's bearer is the one constant the lane config also
 * hands the server (`./_helpers/edge-contract-token.ts`).
 *
 * No Motir UI surface is rendered, so no chaptered pacing: the story is declared
 * for the lane's membership guard and nothing else is recorded.
 *
 * ── NOT ASSERTED HERE ──────────────────────────────────────────────────────
 * The stored access reset to null: the column is NOT NULL with a
 * `members_only` default, so only the default itself is walkable; the resolver's
 * fail-closed rule for a value it does not know stays the unit tests'.
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 });

const PASSWORD = 'Sup3rSecret!Pass';
const OWNER = 'hosts-owner@motir.test';
const ADMIN = 'hosts-admin@motir.test';
const BASE = 'motir.e2e';
const LABEL = 'acme';
const BARE = `${LABEL}.${BASE}`;
const SLUG = 'shop';
const APP_HOST = `${SLUG}--${LABEL}.${BASE}`;
const CUSTOMER = 'shop.customer.test';
// A project identifier is 3-5 characters; a longer one is clamped, so name it as stored.
const PROJECT_KEY = 'ROADM';

const ids = { workspace: '', project: '', repo: '', application: '', release: '', appRef: '' };

type Answer = { status: number; body: Record<string, unknown> };

/** One host asked over HTTP, with the edge's bearer or without it. */
async function ask(
  request: APIRequestContext,
  host: string,
  credentialed: boolean,
): Promise<Answer> {
  const res = await request.get(`/api/public/hosts/${encodeURIComponent(host)}`, {
    headers: credentialed ? { authorization: `Bearer ${E2E_EDGE_CONTRACT_TOKEN}` } : {},
  });
  return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
}

/** An `application` answer: the workspace, the application and — credentialed only — an upstream. */
function expectApplication(answer: Answer, credentialed: boolean) {
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({
    kind: 'application',
    workspace: { name: 'Acme' },
    application: { id: ids.application, slug: SLUG },
  });
  if (!credentialed) {
    expect(answer.body).not.toHaveProperty('upstream');
    return;
  }
  const upstream = answer.body['upstream'] as { origin: string; appRef: string };
  expect(new URL(upstream.origin).protocol).toBe('https:');
  expect(upstream.appRef).toBe(ids.appRef);
}

function expectMembersOnly(answer: Answer) {
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({
    kind: 'members_only_application',
    workspace: { name: 'Acme' },
    application: { id: ids.application, slug: SLUG },
  });
  expect(answer.body).not.toHaveProperty('upstream');
}

function expectNoApplication(answer: Answer) {
  expect(answer.status).toBe(200);
  expect(answer.body).toEqual({ kind: 'no_application', workspace: { name: 'Acme' } });
}

const NOT_FOUND = { code: 'NOT_FOUND' };

/** Both hosts, asked anonymously and credentialed — the four calls a case reads. */
async function askAll(request: APIRequestContext) {
  const out: Record<string, Answer> = {};
  for (const host of [BARE, APP_HOST]) {
    for (const credentialed of [false, true]) {
      out[`${host}|${credentialed ? 'edge' : 'anon'}`] = await ask(request, host, credentialed);
    }
  }
  return out;
}

/** Switch the application's stored access through the project administrator's route. */
async function setAccess(page: Page, access: 'public' | 'members_only') {
  const res = await page.request.put(
    `/api/projects/${PROJECT_KEY}/repositories/${ids.repo}/production/access`,
    { data: { access } },
  );
  if (res.status() !== 200) {
    // Say what the same actor sees of the row, so a refusal names its layer.
    const list = await page.request.get(`/api/projects/${PROJECT_KEY}/repositories`);
    const read = await page.request.get(
      `/api/projects/${PROJECT_KEY}/repositories/${ids.repo}/production/access`,
    );
    throw new Error(
      `access PUT ${res.status()} ${await res.text()} · list ${list.status()} ${(await list.text()).slice(0, 600)} · GET ${read.status()} ${await read.text()}`,
    );
  }
  expect(await res.json()).toMatchObject({ access });
}

/** Make Acme the session's workspace: with no cookie it resolves the owner's default one. */
const pinWorkspace = (page: Page) =>
  page
    .context()
    .addCookies([{ name: 'workspace_id', value: ids.workspace, domain: 'localhost', path: '/' }]);

const setDefaultApplication = (applicationId: string | null) =>
  adminDb.workspace.update({
    where: { id: ids.workspace },
    data: { defaultApplicationId: applicationId },
  });

test.beforeAll(async () => {
  await resetDatabase();

  const owner = await usersService.createUser({
    email: OWNER,
    password: PASSWORD,
    name: 'Ada Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Acme',
    ownerUserId: owner.id,
  });
  const project = await projectsService.createProject({
    name: 'Acme roadmap',
    identifier: PROJECT_KEY,
    workspaceId: workspace.id,
    actorUserId: owner.id,
  });
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: owner.id, workspaceId: workspace.id } },
    data: { activeProjectId: project.id },
  });
  // A PUBLIC project, so the owner browses it however the session resolves; the
  // private-project test below flips it and puts it back.
  await adminDb.project.update({ where: { id: project.id }, data: projectAccessData('public') });
  ids.workspace = workspace.id;
  ids.project = project.id;

  // The project's administrator, who switches the application's access. A
  // workspace ADMIN, never the owner, as the environment and production seeds do:
  // the access route reads the project as that person would.
  const admin = await usersService.createUser({
    email: ADMIN,
    password: PASSWORD,
    name: 'Ana Admin',
  });
  await workspacesService.addMember({ userId: admin.id, workspaceId: workspace.id });
  await adminDb.projectMembership.create({
    data: { userId: admin.id, projectId: project.id, workspaceId: workspace.id },
  });
  await setWorkspaceRoleFor(admin.id, workspace.id, 'admin');
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId: admin.id, workspaceId: workspace.id } },
    data: { activeProjectId: project.id },
  });

  // The workspace may hold a motir.site name only with a repository Motir created.
  const repo = await seedMotirRepository({
    workspaceId: workspace.id,
    projectId: project.id,
    name: SLUG,
  });
  ids.repo = repo.id;

  // The production release, arranged at the lane's fake hosting port through its
  // own controls: the store file the webServer reads for the upstream.
  const port = previewHostingFake('fly');
  const environment = { kind: 'production' as const };
  const app = await port.ensureApp({ repositoryId: repo.id, environment });
  await port.deploy({
    appRef: app.appRef,
    environment,
    artifact: { kind: 'image', ref: `registry.fly.io/${app.appRef}:${'a'.repeat(40)}` },
    runtime: {
      port: 3000,
      healthCheck: { path: '/api/health' },
      startCommand: 'node server.js',
      database: { kind: 'none' },
    },
    env: [],
    idle: { mode: 'always_on' },
  });
  port.setHealth(app.appRef, 'healthy');
  ids.appRef = app.appRef;

  const application = await adminDb.hostedApplication.create({
    data: {
      workspaceId: workspace.id,
      projectId: project.id,
      projectRepositoryId: repo.id,
      target: 'fly',
      slug: SLUG,
      productionAddress: APP_HOST,
      productionAppName: app.appRef,
      productionEnabledAt: new Date(),
    },
  });
  const release = await adminDb.hostedRelease.create({
    data: {
      workspaceId: workspace.id,
      applicationId: application.id,
      commitSha: 'a'.repeat(40),
      cause: 'merge',
      state: 'live',
      liveAt: new Date(),
    },
  });
  await adminDb.hostedApplication.update({
    where: { id: application.id },
    data: { currentReleaseId: release.id },
  });
  ids.application = application.id;
  ids.release = release.id;

  await setDefaultApplication(application.id);
  // The claimed name, written as the row a claim writes: the base is the SERVER's.
  await adminDb.publicAddress.create({
    data: {
      workspaceId: workspace.id,
      hostname: BARE,
      kind: 'workspace_subdomain',
      status: 'active',
    },
  });
});

test('a public application answers on the bare and the app host, with an upstream for the edge only', async ({
  page,
  request,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-11284');
  await signIn(page, ADMIN, PASSWORD);
  await pinWorkspace(page);

  // The stored access starts at its migrated default.
  const before = await askAll(request);
  expectMembersOnly(before[`${BARE}|anon`]!);

  await setAccess(page, 'public');
  const answers = await askAll(request);
  expectApplication(answers[`${BARE}|edge`]!, true);
  expectApplication(answers[`${BARE}|anon`]!, false);
  // The host the application's address builds answers the same application.
  expectApplication(answers[`${APP_HOST}|edge`]!, true);
  expectApplication(answers[`${APP_HOST}|anon`]!, false);
  expect(answers[`${APP_HOST}|edge`]!.body['upstream'] as object).toEqual(
    answers[`${BARE}|edge`]!.body['upstream'],
  );
});

test('a members-only application, set or left at its default, is never served an upstream', async ({
  page,
  request,
}) => {
  await signIn(page, ADMIN, PASSWORD);
  await pinWorkspace(page);
  await setAccess(page, 'members_only');

  const answers = await askAll(request);
  expect(Object.keys(answers)).toHaveLength(4);
  for (const answer of Object.values(answers)) expectMembersOnly(answer);

  // The migrated default is the same value: a row written with no access at all
  // answers identically (the column is NOT NULL, so null is not a reachable state).
  const stored = await adminDb.hostedApplication.findUniqueOrThrow({
    where: { id: ids.application },
    select: { access: true },
  });
  expect(stored.access).toBe('members_only');
  await setAccess(page, 'public');
});

test('clearing the default application, or releasing nothing, answers no_application on the bare host', async ({
  request,
}) => {
  await setDefaultApplication(null);
  expectNoApplication(await ask(request, BARE, false));
  expectNoApplication(await ask(request, BARE, true));
  // The app host still answers its application.
  expectApplication(await ask(request, APP_HOST, true), true);
  expectApplication(await ask(request, APP_HOST, false), false);

  // A default with no production release.
  await setDefaultApplication(ids.application);
  await adminDb.hostedApplication.update({
    where: { id: ids.application },
    data: { currentReleaseId: null },
  });
  expectNoApplication(await ask(request, BARE, false));
  expectNoApplication(await ask(request, BARE, true));

  await adminDb.hostedApplication.update({
    where: { id: ids.application },
    data: { currentReleaseId: ids.release },
  });
  expectApplication(await ask(request, BARE, true), true);
});

test('a workspace whose every project is private answers exactly as with a public project', async ({
  request,
}) => {
  // The baseline is a PUBLIC project; the earlier tests left it at the default,
  // which the contract never reads.
  await adminDb.project.updateMany({
    where: { workspaceId: ids.workspace },
    data: projectAccessData('public'),
  });
  const publicAnswers = await askAll(request);

  await adminDb.project.updateMany({
    where: { workspaceId: ids.workspace },
    data: projectAccessData('members'),
  });
  try {
    const privateAnswers = await askAll(request);
    expect(privateAnswers).toEqual(publicAnswers);
    expectApplication(privateAnswers[`${BARE}|edge`]!, true);
    expectApplication(privateAnswers[`${BARE}|anon`]!, false);
    expectApplication(privateAnswers[`${APP_HOST}|edge`]!, true);
    expectApplication(privateAnswers[`${APP_HOST}|anon`]!, false);
  } finally {
    await adminDb.project.updateMany({
      where: { workspaceId: ids.workspace },
      data: projectAccessData('public'),
    });
  }
});

test('an issued customer domain bound to the application answers it, with an upstream for the edge only', async ({
  request,
}) => {
  await adminDb.publicAddress.create({
    data: {
      workspaceId: ids.workspace,
      applicationId: ids.application,
      hostname: CUSTOMER,
      kind: 'custom_domain',
      status: 'issued',
      issuedAt: new Date(),
    },
  });
  expectApplication(await ask(request, CUSTOMER, true), true);
  expectApplication(await ask(request, CUSTOMER, false), false);
});

test('a released label, the apex and every unknown host answer the one identical 404', async ({
  request,
}) => {
  // Release the label: the row goes, while the stored production address stays.
  await adminDb.publicAddress.deleteMany({ where: { hostname: BARE } });
  const stored = await adminDb.hostedApplication.findUniqueOrThrow({
    where: { id: ids.application },
    select: { productionAddress: true },
  });
  expect(stored.productionAddress).toBe(APP_HOST);

  const released = await ask(request, APP_HOST, true);
  expect(released).toEqual({ status: 404, body: NOT_FOUND });
  expect(await ask(request, BARE, true)).toEqual(released);

  // Held again, the label answers; the 404s below are compared against `released`.
  await adminDb.publicAddress.create({
    data: {
      workspaceId: ids.workspace,
      hostname: BARE,
      kind: 'workspace_subdomain',
      status: 'active',
    },
  });
  expectApplication(await ask(request, APP_HOST, true), true);

  for (const host of [
    BASE,
    `nobody.${BASE}`,
    `ghost--${LABEL}.${BASE}`,
    `${LABEL}--labs.${BASE}`,
  ]) {
    for (const credentialed of [false, true]) {
      expect(
        await ask(request, host, credentialed),
        `${host} credentialed=${credentialed}`,
      ).toEqual(released);
    }
  }
});
