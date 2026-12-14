import { randomInt } from 'node:crypto';
import type { Browser, Page } from '@playwright/test';
import { test, expect, FIRST_PAINT_MS } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { E2E_PROVISIONING_ORG } from './_helpers/github-const';
import { holdScheduledJob } from './_helpers/scheduled-job-hold';
import { signIn } from './_helpers/shell-session';
import {
  SCIP_COMMIT,
  SHELL_REFUSED_401,
  runShellUpload,
  startScipUploadLane,
  type ScipUploadLane,
} from './_helpers/scip-upload-lane';
import { linkProjectRepo } from '../helpers/projectRepoLink';
import { setWorkspaceRoleFor } from '../helpers/workspaceRoleFixtures';
import {
  CODEGRAPH_REPOSITORY_ID_VARIABLE,
  SCIP_UPLOAD_TOKEN_SECRET,
} from '@/lib/codeGraph/scipUploadActionsNames';
import { SCIP_UPLOAD_CREDENTIAL_MAINTENANCE_CRON } from '@/lib/jobs/definitions/scipUploadCredentialMaintenance';
import { SEED_SOURCE_ORGANIZATION } from '@/lib/projectRepos/vocabulary';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import en from '@/messages/en.json';

// STORY MOTIR-12262's ACCEPTANCE RECORDING (MOTIR-12345): SCIP upload credentials, end
// to end — the story's verification recipe in one chaptered walk.
//
// ⚠️ WHAT A MOTIR-HOSTED REPOSITORY SHOWS: NOTHING. The approved design (MOTIR-12338,
// redrawn after two send-backs) is that a person never sees, mints, lists or revokes
// a Motir-hosted repository's upload credential — Motir keeps it. So every hosted
// chapter proves its state TWICE, from the two places it really lives — the row's
// `scipUploadManagedState` and what the repository's Actions hold — and proves on
// camera that the room shows no credential control or status for that row in any of
// the three states, and that the person routes refuse it 409 managed-by-Motir.
//
// THE BOUNDARIES (`tests/e2e/_helpers/scip-upload-lane.ts`):
//   - motir-ai + the code graph: ONE state file (`lib/test-scip-upload-mock.ts`)
//     answered by the webServer's seam for a person, by the runner's maintenance tick,
//     and by the runner's loopback code-graph stand-in the shell form uploads to;
//   - GitHub: the repository-Actions libsodium fake inside the tick, so every sealed
//     secret is opened and compared;
//   - the shell form: the SHIPPED `scripts/scip-upload/scip-upload.sh`, a child process.
// The hourly job's schedule is HELD, and its body (`sweep()`) runs in the runner, as
// `reconcile-tick.ts` drives the reconcile. Nothing sleeps: every wait is on a
// response, a child's exit, or a rendered element.

const ROOM = '/settings/project/repositories';
const PASSWORD = 'scip-upload-e2e-pass-12262';
const PROJECT_KEY = 'SCIP';
const IMPORTED_ORG = 'acme-labs';
const JOB_ID = 'system.scip-upload-credential-maintenance';
const tc = en.repositoryUploadCredentials;

test.describe.configure({ timeout: 600_000 });

interface Seed {
  ownerEmail: string;
  viewerEmail: string;
  hosted: { rowId: string; repoRef: string; name: string };
  billing: { rowId: string; repoRef: string };
  docs: { rowId: string; repoRef: string };
}

let seed: Seed;
let lane: ScipUploadLane;

async function seedRoom(slug: string): Promise<Seed> {
  const owner = await usersService.createUser({
    email: `scip-owner-${slug}@example.com`,
    password: PASSWORD,
    name: 'Olivia Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Acme Workspace',
    ownerUserId: owner.id,
  });
  const project = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: owner.id,
    name: 'Acme Shop',
    identifier: PROJECT_KEY,
  });

  const base = 870_000_000 + randomInt(1_000_000) * 10;
  const hostedName = `shop-web-${slug}`;
  // A repository Motir CREATED on its provisioning org: Motir-hosted.
  await githubInstallationService.persistInstallation({
    workspaceId: workspace.id,
    installation: {
      installationId: String(base + 7),
      accountLogin: E2E_PROVISIONING_ORG,
      accountType: 'Organization',
    },
    repos: [
      {
        providerRepoId: String(base + 1),
        owner: E2E_PROVISIONING_ORG,
        name: hostedName,
        defaultBranch: 'main',
        archived: false,
      },
    ],
  });
  // Two repositories the organisation already owned, connected: imported.
  await githubInstallationService.persistInstallation({
    workspaceId: workspace.id,
    installation: {
      installationId: String(base + 8),
      accountLogin: IMPORTED_ORG,
      accountType: 'Organization',
    },
    repos: [
      {
        providerRepoId: String(base + 2),
        owner: IMPORTED_ORG,
        name: `billing-${slug}`,
        defaultBranch: 'main',
        archived: false,
      },
      {
        providerRepoId: String(base + 3),
        owner: IMPORTED_ORG,
        name: `docs-${slug}`,
        defaultBranch: 'main',
        archived: false,
      },
    ],
  });
  const link = async (providerRepoId: string, name: string, role: 'web' | 'api' | 'other') => {
    const githubRepo = await adminDb.githubRepo.findFirstOrThrow({
      where: { workspaceId: workspace.id, repoId: providerRepoId },
    });
    return linkProjectRepo({
      workspaceId: workspace.id,
      projectId: project.id,
      githubRepoId: githubRepo.id,
      name,
      role,
    });
  };
  const hostedRow = await link(String(base + 1), hostedName, 'web');
  await adminDb.projectRepo.update({
    where: { id: hostedRow.id },
    data: { state: 'created', seedSource: 'nextjs-prisma-fly-starter' },
  });
  const billingRow = await link(String(base + 2), `billing-${slug}`, 'api');
  const docsRow = await link(String(base + 3), `docs-${slug}`, 'other');
  // Picked from the organisation, as the room's Add repository records it: the
  // room files a row under "From your organisation" by this source alone.
  await adminDb.projectRepo.updateMany({
    where: { id: { in: [billingRow.id, docsRow.id] } },
    data: { seedSource: SEED_SOURCE_ORGANIZATION },
  });

  // A workspace VIEWER on the project: a member without `repository:manage`.
  const viewerEmail = `scip-viewer-${slug}@example.com`;
  const viewer = await usersService.createUser({
    email: viewerEmail,
    password: PASSWORD,
    name: 'Val Viewer',
  });
  await workspacesService.addMember({ userId: viewer.id, workspaceId: workspace.id });
  await db.projectMembership.create({
    data: { userId: viewer.id, workspaceId: workspace.id, projectId: project.id },
  });
  await setWorkspaceRoleFor(viewer.id, workspace.id, 'viewer');
  await db.workspaceMembership.update({
    where: { userId_workspaceId: { userId: viewer.id, workspaceId: workspace.id } },
    data: { activeProjectId: project.id },
  });

  return {
    ownerEmail: owner.email,
    viewerEmail,
    hosted: {
      rowId: hostedRow.id,
      repoRef: `${E2E_PROVISIONING_ORG}/${hostedName}`,
      name: hostedName,
    },
    billing: { rowId: billingRow.id, repoRef: `${IMPORTED_ORG}/billing-${slug}` },
    docs: { rowId: docsRow.id, repoRef: `${IMPORTED_ORG}/docs-${slug}` },
  };
}

test.beforeEach(async () => {
  await resetDatabase();
  await holdScheduledJob(JOB_ID, SCIP_UPLOAD_CREDENTIAL_MAINTENANCE_CRON);
  seed = await seedRoom(String(randomInt(100_000, 999_999)));
  lane = await startScipUploadLane();
});

test.afterEach(async () => {
  await lane.close();
});

const main = (page: Page) => page.getByRole('main');
const credentialsRoute = (rowId: string) =>
  `/api/projects/${PROJECT_KEY}/repositories/${rowId}/scip-upload-credentials`;

async function openRoom(page: Page): Promise<void> {
  expect((await page.goto(ROOM))?.status()).toBe(200);
  await expect(
    main(page).getByRole('heading', { name: en.repositoryTakeover.title }).first(),
  ).toBeVisible({ timeout: FIRST_PAINT_MS });
}

/** The hosted row in the room shows its repository and nothing about upload credentials. */
async function expectHostedRowShowsNothing(page: Page): Promise<void> {
  const hosted = main(page).getByRole('region', { name: en.repositoryTakeover.hostedHeading });
  await expect(hosted).toContainText(seed.hosted.name);
  await expect(hosted).not.toContainText(/credential|MOTIR_SCIP|cgk_/i);
  await expect(
    main(page).getByRole('button', {
      name: tc.rowActionLabel.replace('{repo}', seed.hosted.repoRef),
    }),
  ).toHaveCount(0);
}

async function managedState(rowId: string) {
  return adminDb.projectRepo.findUniqueOrThrow({
    where: { id: rowId },
    select: {
      scipUploadManagedState: true,
      scipUploadInstalledCredentialId: true,
      scipUploadPendingCredentialId: true,
      scipUploadRepairStep: true,
    },
  });
}

async function openCredentials(page: Page, repoRef: string) {
  await main(page)
    .getByRole('button', { name: tc.rowActionLabel.replace('{repo}', repoRef) })
    .click();
  const dialog = page.getByRole('dialog', { name: tc.title.replace('{repo}', repoRef) });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Mint through the dialog and return what the show-once panel printed. */
async function mintThroughDialog(page: Page, repoRef: string, name: string) {
  const dialog = page.getByRole('dialog', { name: tc.title.replace('{repo}', repoRef) });
  await dialog.getByLabel(tc.nameLabel).fill(name);
  const minted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/scip-upload-credentials$/.test(r.url()),
  );
  await dialog.getByRole('button', { name: tc.mint }).click();
  expect((await minted).status()).toBe(201);
  const shown = page.getByRole('dialog', { name: tc.shownTitle });
  await expect(shown).toBeVisible();
  const field = async (f: string) =>
    (await shown.locator(`[data-field="${f}"] code`).textContent())?.trim() ?? '';
  const printed = {
    token: await field('token'),
    repositoryId: await field('repositoryId'),
    uploadUrl: await field('uploadUrl'),
  };
  return { shown, printed };
}

async function finishShown(page: Page) {
  const shown = page.getByRole('dialog', { name: tc.shownTitle });
  await expect(shown.getByRole('button', { name: tc.done })).toBeDisabled();
  await shown.getByLabel(tc.understood).check();
  await shown.getByRole('button', { name: tc.done }).click();
  await expect(shown).toHaveCount(0);
}

async function asViewer(browser: Browser, baseURL: string) {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  await signIn(page, seed.viewerEmail, PASSWORD);
  return { page, close: () => context.close() };
}

test('Motir keeps a hosted repository’s upload credential out of sight; a person mints, uses and revokes an imported one', async ({
  page,
  browser,
  baseURL,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-12262');
  await signIn(page, seed.ownerEmail, PASSWORD);

  await chapter(
    'A hosted repository the code graph has not registered: Motir waits, writes nothing, and the room shows nothing',
    async () => {
      expect(await lane.maintainRow(seed.hosted.rowId)).toEqual({
        rowId: seed.hosted.rowId,
        outcome: 'waiting',
      });
      expect((await managedState(seed.hosted.rowId)).scipUploadManagedState).toBe(
        'waiting_for_code_graph',
      );
      expect(lane.installed(seed.hosted.repoRef)).toEqual({});
      expect(lane.state().credentials).toEqual([]);

      await openRoom(page);
      await expectHostedRowShowsNothing(page);
      await beat();
    },
  );

  await chapter(
    'Once registered, the hourly job mints one credential and installs it in the repository’s Actions — still nothing in the room',
    async () => {
      lane.register(seed.hosted.repoRef);
      expect(await lane.sweep()).toMatchObject({ installed: 1, waiting: 0, repairing: 0 });

      const state = lane.state();
      const live = state.credentials.filter((c) => c.revokedAt === null);
      expect(live).toHaveLength(1);
      const row = await managedState(seed.hosted.rowId);
      expect(row).toMatchObject({
        scipUploadManagedState: 'installed',
        scipUploadInstalledCredentialId: live[0]!.credentialId,
        scipUploadPendingCredentialId: null,
      });
      expect(lane.installed(seed.hosted.repoRef)).toEqual({
        token: live[0]!.token,
        repositoryId: state.repositoryIds[seed.hosted.repoRef],
        uploadUrl: lane.uploadUrl,
      });
      // Sealed, never sent in the clear.
      for (const call of lane.github) expect(call.rawBody ?? '').not.toContain(live[0]!.token);
      expect(lane.unexpected).toEqual([]);

      await openRoom(page);
      await expectHostedRowShowsNothing(page);
      await beat();
    },
  );

  await chapter(
    'No person can mint, list or revoke a hosted repository’s credential: each route answers 409 managed by Motir',
    async () => {
      const installedId = (await managedState(seed.hosted.rowId)).scipUploadInstalledCredentialId!;
      const before = lane.state().journal.length;
      const answers = [
        await page.request.post(credentialsRoute(seed.hosted.rowId), { data: { name: 'mine' } }),
        await page.request.get(credentialsRoute(seed.hosted.rowId)),
        await page.request.post(`${credentialsRoute(seed.hosted.rowId)}/${installedId}/revoke`),
      ];
      for (const answer of answers) {
        expect(answer.status()).toBe(409);
        expect(await answer.json()).toMatchObject({
          code: 'scip_upload_credential_managed_by_motir',
          retryable: false,
        });
      }
      // None of them reached motir-ai.
      expect(lane.state().journal.slice(before)).toEqual([]);
      await beat();
    },
  );

  await chapter(
    'The shell form uploads with what Motir installed, and the code graph accepts it',
    async () => {
      const installed = lane.installed(seed.hosted.repoRef);
      const run = await runShellUpload(installed);
      expect(run.code).toBe(0);
      expect(run.last).toMatch(
        new RegExp(
          `^accepted: upload \\S+ is accepted for ${SCIP_COMMIT} — the code graph ingests it from here$`,
        ),
      );
      expect(run.out).not.toContain(installed.token!);
      await beat();
    },
  );

  await chapter(
    'A variable changed by hand is written back on the next pass, with no new credential',
    async () => {
      const mintsBefore = lane.state().credentials.length;
      lane.repoActions.variables(seed.hosted.repoRef).set(CODEGRAPH_REPOSITORY_ID_VARIABLE, 'x');
      expect(await lane.maintainRow(seed.hosted.rowId)).toMatchObject({
        outcome: 'installed',
        action: 'repaired',
      });
      expect(lane.installed(seed.hosted.repoRef).repositoryId).toBe(
        lane.state().repositoryIds[seed.hosted.repoRef],
      );
      expect(lane.state().credentials).toHaveLength(mintsBefore);
      await beat();
    },
  );

  await chapter(
    'A deleted secret is rotated: the old token is refused 401, the new one is accepted',
    async () => {
      const old = lane.installed(seed.hosted.repoRef);
      lane.repoActions.secrets(seed.hosted.repoRef).delete(SCIP_UPLOAD_TOKEN_SECRET);
      expect(await lane.maintainRow(seed.hosted.rowId)).toMatchObject({
        outcome: 'installed',
        action: 'rotated',
      });
      const fresh = lane.installed(seed.hosted.repoRef);
      expect(fresh.token).not.toBe(old.token);
      expect(
        lane
          .state()
          .credentials.filter((c) => c.repoRef === seed.hosted.repoRef && c.revokedAt === null),
      ).toHaveLength(1);

      const stale = await runShellUpload(old);
      expect(stale.code).toBe(1);
      expect(stale.last).toBe(SHELL_REFUSED_401);
      const ok = await runShellUpload(fresh);
      expect(ok.code).toBe(0);
      expect(ok.last).toMatch(/^accepted: /);
      await beat();
    },
  );

  await chapter(
    'A failed secret write leaves the row repairing — still nothing in the room — and the next pass installs',
    async () => {
      lane.repoActions.secrets(seed.hosted.repoRef).delete(SCIP_UPLOAD_TOKEN_SECRET);
      lane.repoActions.failNext('PUT', `/secrets/${SCIP_UPLOAD_TOKEN_SECRET}`, 500);
      expect(await lane.maintainRow(seed.hosted.rowId)).toMatchObject({
        outcome: 'repairing',
        step: 'secret',
      });
      expect(await managedState(seed.hosted.rowId)).toMatchObject({
        scipUploadManagedState: 'repairing',
        scipUploadRepairStep: 'secret',
      });
      await openRoom(page);
      await expectHostedRowShowsNothing(page);

      expect(await lane.maintainRow(seed.hosted.rowId)).toMatchObject({ outcome: 'installed' });
      expect((await managedState(seed.hosted.rowId)).scipUploadManagedState).toBe('installed');
      const repaired = await runShellUpload(lane.installed(seed.hosted.repoRef));
      expect(repaired.last).toMatch(/^accepted: /);
      expect(lane.unexpected).toEqual([]);
      await beat();
    },
  );

  let minted: { token: string; repositoryId: string; uploadUrl: string };

  await chapter(
    'On an imported repository a person mints a credential, and its token is shown once',
    async () => {
      lane.register(seed.billing.repoRef);
      await openRoom(page);
      const dialog = await openCredentials(page, seed.billing.repoRef);
      await expect(dialog.getByText(tc.empty)).toBeVisible();
      const { printed } = await mintThroughDialog(page, seed.billing.repoRef, 'GitHub Actions');
      const issued = lane.state().credentials.at(-1)!;
      expect(printed).toEqual({
        token: issued.token,
        repositoryId: lane.state().repositoryIds[seed.billing.repoRef],
        uploadUrl: lane.uploadUrl,
      });
      minted = printed;
      await beat();
      await finishShown(page);
      // Motir wrote nothing into the imported repository.
      expect(lane.installed(seed.billing.repoRef)).toEqual({});
    },
  );

  await chapter(
    'Closed and reloaded, the list shows the credential by name and prefix — never the token',
    async () => {
      await page.keyboard.press('Escape');
      await page.reload();
      await expect(
        main(page).getByRole('heading', { name: en.repositoryTakeover.title }).first(),
      ).toBeVisible({ timeout: FIRST_PAINT_MS });
      const dialog = await openCredentials(page, seed.billing.repoRef);
      const row = dialog.locator('[data-element="credential-row"]');
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('GitHub Actions');
      await expect(row).toContainText(minted.token.slice(0, 12));
      await expect(page.locator('body')).not.toContainText(minted.token);
      await beat();
    },
  );

  await chapter('The shell form uploads with the copied token, and it is accepted', async () => {
    const run = await runShellUpload(minted);
    expect(run.code).toBe(0);
    expect(run.last).toMatch(/^accepted: /);
  });

  await chapter('Revoked in the room, the same token is refused 401', async () => {
    const dialog = page.getByRole('dialog', {
      name: tc.title.replace('{repo}', seed.billing.repoRef),
    });
    await dialog
      .getByRole('button', { name: tc.revokeLabel.replace('{name}', 'GitHub Actions') })
      .click();
    const confirm = page.getByRole('dialog', {
      name: tc.revokeTitle.replace('{name}', 'GitHub Actions'),
    });
    const revoked = page.waitForResponse((r) => /\/revoke$/.test(r.url()));
    await confirm.getByRole('button', { name: tc.revokeConfirm }).click();
    expect((await revoked).status()).toBe(200);
    await expect(dialog.locator('[data-element="credential-row"]')).toContainText(
      tc.revokedOn.replace(' {date}', ''),
    );
    const run = await runShellUpload(minted);
    expect(run.code).toBe(1);
    expect(run.last).toBe(SHELL_REFUSED_401);
    await beat();
  });

  await chapter(
    'The code graph unavailable: nothing is made, and Retry mints the credential',
    async () => {
      lane.failNext('POST /v1/code-graph/upload-credentials', 'codegraph_unavailable', 503);
      const dialog = page.getByRole('dialog', {
        name: tc.title.replace('{repo}', seed.billing.repoRef),
      });
      await dialog.getByLabel(tc.nameLabel).fill('Buildkite');
      await dialog.getByRole('button', { name: tc.mint }).click();
      const alert = dialog.getByRole('alert').filter({ hasText: tc.refusedUnavailable });
      await expect(alert).toBeVisible();
      await beat();
      const retried = page.waitForResponse(
        (r) => r.request().method() === 'POST' && /\/scip-upload-credentials$/.test(r.url()),
      );
      await alert.getByRole('button', { name: tc.retry }).click();
      expect((await retried).status()).toBe(201);
      await finishShown(page);
    },
  );

  await chapter('A sixth live credential is refused: revoke one first', async () => {
    // Four more live in the code graph's store beside Buildkite: five in all.
    lane.seedLive(seed.billing.repoRef, 4);
    const dialog = page.getByRole('dialog', {
      name: tc.title.replace('{repo}', seed.billing.repoRef),
    });
    const before = lane.state().credentials.length;
    await dialog.getByLabel(tc.nameLabel).fill('CircleCI');
    await dialog.getByRole('button', { name: tc.mint }).click();
    await expect(
      dialog.getByRole('alert').filter({
        hasText: tc.refusedLimit.replace('{repo}', seed.billing.repoRef).replace('{limit}', '5'),
      }),
    ).toBeVisible();
    expect(lane.state().credentials).toHaveLength(before);
    await beat();
    await page.keyboard.press('Escape');
  });

  await chapter(
    'A repository the code graph has not registered: no credential is made',
    async () => {
      const dialog = await openCredentials(page, seed.docs.repoRef);
      const before = lane.state().credentials.length;
      await dialog.getByLabel(tc.nameLabel).fill('GitHub Actions');
      await dialog.getByRole('button', { name: tc.mint }).click();
      await expect(
        dialog
          .getByRole('alert')
          .filter({ hasText: tc.refusedNotRegistered.replace('{repo}', seed.docs.repoRef) })
          .first(),
      ).toBeVisible();
      expect(lane.state().credentials).toHaveLength(before);
      await beat();
      await page.keyboard.press('Escape');
    },
  );

  await chapter('A viewer is refused the room, and the credential routes answer 403', async () => {
    const viewer = await asViewer(browser, baseURL!);
    try {
      await viewer.page.goto(ROOM);
      await expect(
        main(viewer.page).getByText(en.settings.noAccess.title, { exact: true }),
      ).toBeVisible({ timeout: FIRST_PAINT_MS });
      await expect(
        main(viewer.page).getByRole('button', { name: new RegExp(tc.rowAction) }),
      ).toHaveCount(0);
      const before = lane.state().journal.length;
      const list = await viewer.page.request.get(credentialsRoute(seed.billing.rowId));
      expect(list.status()).toBe(403);
      const mint = await viewer.page.request.post(credentialsRoute(seed.billing.rowId), {
        data: { name: 'viewer' },
      });
      expect(mint.status()).toBe(403);
      expect(lane.state().journal.slice(before)).toEqual([]);
    } finally {
      await viewer.close();
    }
  });
});
