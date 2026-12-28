import { MOTIR_SYSTEM_USER_EMAIL, MOTIR_SYSTEM_USER_NAME } from '@/lib/ai/systemPrincipal';
import type { Page, Response } from '@playwright/test';
import { test, expect } from './_helpers/promoted-regression';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signUpToOnboarding } from './_helpers/shell-session';
import { setReaderLanguage } from './_helpers/reader-language';
import { assertNoRawKeys } from './_helpers/i18n-walk';
import {
  freeOrgState,
  paidOrgState,
  resetBillingFixture,
  setOrgBillingState,
} from './_helpers/billing';
import { githubJournal, resetGithubFixture } from './_helpers/repository-set-seed';
import {
  clearAppKeyMintRefusal,
  readAppKeysJournal,
  refuseAppKeyMint,
  resetAppKeysJournal,
} from './_helpers/app-keys-seam';
import { holdScheduledJob } from './_helpers/scheduled-job-hold';
import {
  containerSecretsForJob,
  fakeContainerForJob,
  markContainerExited,
  postSucceededResult,
} from './_helpers/generation-job-boundary';
import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import { PENDING_IDEA_COOKIE } from '@/lib/onboarding/pendingIdea';
import { matchBuildDirectlyStarter } from '@/lib/hosting/buildDirectlyUseCase';
import {
  DIRECT_BUILD_BUDGET_SWEEP_CRON,
  directBuildBudgetSweep,
} from '@/lib/jobs/definitions/directBuildBudgetSweep';
import {
  DIRECT_RUN_CREDIT_SWEEP_CRON,
  directRunCreditSweep,
} from '@/lib/jobs/definitions/directRunCreditSweep';
import { PROJECT_SETTINGS_NAV } from '@/lib/settings/projectSettingsNav';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { projectsService } from '@/lib/services/projectsService';
import { seedRegistryService } from '@/lib/services/seedRegistryService';
import { ORGANIZATION_ROLE } from '@/lib/organizations/roles';
import enMessages from '@/messages/en.json';
import zhMessages from '@/messages/zh.json';

/**
 * STORY MOTIR-8363 — Build it directly launches the build-directly project (Subtask
 * MOTIR-13213), walked in a browser against the lane that carries every boundary: the
 * motir-ai usage read (billing fixture), the template-seeded repository create and its
 * readiness read (GitHub fixture and journal), the gateway app-lane mint (app-keys seam), the
 * fake fleet and its shared container store, and the Postgres job worker.
 *
 *  1. An own-use idea: one build-directly project, one Motir-created repository seeded from
 *     the matched starter, `internal_tool`, one build record, one app-lane mint, no key value
 *     anywhere a page or the GitHub journal could hold it, the starter copy untouched, no
 *     plan handoff — then the job succeeds with several destinations and the app shell is on.
 *  2. A multi-tenant idea built directly anyway: `mvp`; a one-destination success leaves the
 *     app-shell entry unset.
 *  3. No credit and an exhausted budget, from both entrances: nothing is created, the notice
 *     shows the refusal's catalogue words and Make a plan stays usable.
 *  4. A forced mint refusal leaves one stated failure and no half-made build; the retry (the
 *     same address) ends with one project, one repository and one job.
 *  5. A double submit leaves one of everything.
 *  6. The refusal in zh, with no raw keys, and no "Prototype" anywhere.
 *
 * Every wait is a response awaited before the action that triggers it, a committed-state read
 * or a rendered element.
 */

const OWN_USE = 'a booking page for my dog-walking business';
const MULTI =
  'a booking platform many dog-walking businesses use to take bookings from their own customers';

const en = enMessages.onboarding;
const zh = zhMessages.onboarding;
const typeHref = PROJECT_SETTINGS_NAV.find((e) => e.id === 'project-type')!.href;

test.describe.configure({ timeout: 480_000 });

test.beforeEach(async () => {
  await resetDatabase();
  // The Motir system account signs the app-shell write; the reset empties the user table
  // the migration provisioned it in.
  await adminDb.user.upsert({
    where: { email: MOTIR_SYSTEM_USER_EMAIL },
    update: {},
    create: { email: MOTIR_SYSTEM_USER_EMAIL, name: MOTIR_SYSTEM_USER_NAME, emailVerified: true },
  });
  resetBillingFixture();
  resetGithubFixture();
  resetAppKeysJournal();
  clearAppKeyMintRefusal();
  // The budget sweep (MOTIR-13556) journals a lift for a plan-holding organisation's app; held
  // off, none lands inside a count of the shared app-keys journal.
  await holdScheduledJob(directBuildBudgetSweep.id, DIRECT_BUILD_BUDGET_SWEEP_CRON);
  // The run-credit sweep (MOTIR-13657) journals a debit read for every run it finds open.
  await holdScheduledJob(directRunCreditSweep.id, DIRECT_RUN_CREDIT_SWEEP_CRON);
});
// A launch that settled `failed` names why on its record; a red run prints it, because the
// page shows only the stated failure and the server log carries no code for a typed one.
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  const records = await adminDb.buildRecord.findMany({
    select: { choiceId: true, outcome: true, failureCode: true, failureMessage: true },
  });
  console.warn(`[build-record] ${JSON.stringify(records)}`);
});
test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

interface Account {
  email: string;
  userId: string;
  workspaceId: string;
  organizationId: string;
}

async function signUpAs(page: Page, email: string): Promise<Account> {
  await signUpToOnboarding(page, email);
  const user = await adminDb.user.findFirstOrThrow({ where: { email } });
  const membership = await adminDb.workspaceMembership.findFirstOrThrow({
    where: { userId: user.id },
  });
  const organization = await adminDb.organizationMembership.findFirstOrThrow({
    where: { userId: user.id, role: ORGANIZATION_ROLE.owner },
  });
  return {
    email,
    userId: user.id,
    workspaceId: membership.workspaceId,
    organizationId: organization.organizationId,
  };
}

/** Every response body the page read, to prove no gateway key value ever reached one. */
function collectBodies(page: Page): () => Promise<string[]> {
  const pending: Array<Promise<string>> = [];
  page.on('response', (response: Response) => {
    pending.push(response.text().catch(() => ''));
  });
  return () => Promise.all(pending);
}

async function carryIdea(page: Page, idea: string) {
  await page.context().addCookies([
    {
      name: PENDING_IDEA_COOKIE,
      value: encodeURIComponent(idea),
      url: new URL('/', page.url()).href,
    },
  ]);
  await page.goto('/onboarding');
}

/** Pick Build it directly on the onboarding entrance — the lead button or the quiet link. */
async function pickBuild(page: Page, idea: string, leads: boolean) {
  await carryIdea(page, idea);
  const build = leads
    ? page.getByRole('button', { name: en.choice.build })
    : page.getByRole('link', { name: en.choice.build });
  await build.click();
}

async function landedOnBuildPage(page: Page) {
  await page.waitForURL((url) => url.pathname === BUILD_PAGE_PATH, { timeout: 150_000 });
}

/** A recorded Build-it-directly pick made without the UI, for the paths the walk reopens. */
async function recordPick(account: Account, idea: string, withProject: boolean) {
  const project = withProject
    ? await adminDb.project.findFirstOrThrow({ where: { workspaceId: account.workspaceId } })
    : null;
  return onboardingChoiceService.createChoice({
    workspaceId: account.workspaceId,
    projectId: project?.id ?? null,
    userId: account.userId,
    ideaText: idea,
    choice: 'build_directly',
  });
}

async function counts(workspaceId: string) {
  return {
    buildDirectlyProjects: await adminDb.project.count({
      where: { workspaceId, kind: 'build_directly' },
    }),
    repositories: await adminDb.projectRepo.count(),
    jobs: await adminDb.generationJob.count(),
    records: await adminDb.buildRecord.count(),
  };
}

const NOTHING = { buildDirectlyProjects: 0, repositories: 0, jobs: 0, records: 0 };

async function launched(account: Account) {
  const project = await adminDb.project.findFirstOrThrow({
    where: { workspaceId: account.workspaceId, kind: 'build_directly' },
  });
  const rows = await adminDb.projectRepo.findMany({ where: { projectId: project.id } });
  const record = await adminDb.buildRecord.findFirstOrThrow({
    where: { workspaceId: account.workspaceId },
  });
  return { project, rows, record };
}

async function succeedJob(
  page: Page,
  jobId: string,
  useCase: string,
  hasMultipleDestinations: boolean,
) {
  await expect.poll(() => fakeContainerForJob(jobId) !== undefined, { timeout: 60_000 }).toBe(true);
  // The report is accepted with a 200: a lane that settled the job before the report fails here.
  expect(await postSucceededResult(page.request, jobId, { useCase, hasMultipleDestinations })).toBe(
    200,
  );
  markContainerExited(jobId);
  await expect
    .poll(
      async () => (await adminDb.generationJob.findUniqueOrThrow({ where: { id: jobId } })).status,
      {
        timeout: 120_000,
      },
    )
    .toBe('succeeded');
}

const appShellEntry = (projectRepositoryId: string) =>
  adminDb.environmentConfigEntry.findFirst({
    where: { projectRepositoryId, environment: 'production', name: 'APP_SHELL_ENABLED' },
  });

test('an own-use idea builds directly: one project, one repository, one key, one job — and the app shell turns on', async ({
  page,
  chapter,
}) => {
  const account = await signUpAs(page, 'build-directly-own-use@example.com');
  setOrgBillingState(account.organizationId, paidOrgState({ balance: 100_000 }));
  const bodies = collectBodies(page);
  const before = await counts(account.workspaceId);
  const projectsBefore = await adminDb.project.count({
    where: { workspaceId: account.workspaceId },
  });

  await chapter('Picking Build it directly lands inside the one new project', async () => {
    await pickBuild(page, OWN_USE, true);
    await landedOnBuildPage(page);
    await expect
      .poll(async () => (await counts(account.workspaceId)).records, { timeout: 60_000 })
      .toBe(before.records + 1);
    const { project } = await launched(account);
    expect(project.kind).toBe('build_directly');
    expect(await adminDb.project.count({ where: { workspaceId: account.workspaceId } })).toBe(
      projectsBefore + 1,
    );
    const active = await projectsService.getActiveProject(account.userId, account.workspaceId);
    expect(active?.id).toBe(project.id);
  });

  const { project, rows, record } = await launched(account);
  const row = rows[0]!;

  await chapter(
    'The repository set holds one Motir-created row, established after the host',
    async () => {
      expect(rows).toHaveLength(1);
      expect(['created', 'connected']).toContain(row.state);
      expect(row.seedSource).not.toBe('organization');
      const starter = matchBuildDirectlyStarter(
        OWN_USE,
        await seedRegistryService.listActiveEntries(),
      ).key;
      expect(row.seedSource).toBe(starter);
      const calls = githubJournal();
      const create = calls.findIndex(
        (c) =>
          c.method === 'POST' &&
          (starter === 'initialised'
            ? /\/orgs\/[^/]+\/repos$/
            : /\/repos\/[^/]+\/[^/]+\/generate$/
          ).test(c.path),
      );
      const ready = calls.findIndex(
        (c, i) =>
          i > create && c.method === 'GET' && c.path.split('?')[0]!.endsWith(`/${row.name}`),
      );
      expect(create).toBeGreaterThanOrEqual(0);
      expect(ready).toBeGreaterThan(create);
    },
  );

  await chapter(
    'The use case is derived, never asked, and the build record keeps the references',
    async () => {
      expect(row.hostingUseCase).toBe('internal_tool');
      expect(record).toMatchObject({
        userId: account.userId,
        projectId: project.id,
        repositoryId: row.id,
        hostingUseCase: 'internal_tool',
        outcome: 'launched',
        failureCode: null,
      });
      expect(record.gatewayKeyRef).not.toBeNull();
      expect(record.generationJobId).not.toBeNull();
      await expect(page.getByText(/use case/i)).toHaveCount(0);
    },
  );

  const jobId = record.generationJobId!;

  await chapter(
    'One app-lane mint, and no key value in a page, the journal or a record',
    async () => {
      const mints = readAppKeysJournal().filter((e) => e.method === 'POST');
      expect(mints).toHaveLength(1);
      expect(readAppKeysJournal().filter((e) => e.method === 'DELETE')).toEqual([]);
      expect(mints[0]!.body).toMatchObject({ projectRef: project.id });
      const { gatewayToken } = containerSecretsForJob(jobId);
      for (const body of await bodies()) expect(body).not.toContain(gatewayToken);
      expect(JSON.stringify(githubJournal())).not.toContain(gatewayToken);
      expect(JSON.stringify({ record, row })).not.toContain(gatewayToken);
      expect(JSON.stringify(readAppKeysJournal())).not.toContain(gatewayToken);
    },
  );

  await chapter('The starter copy is the template as it stands', async () => {
    const writes = githubJournal().filter((c) => c.method !== 'GET' && /\/contents\//.test(c.path));
    expect(writes.filter((c) => c.path.includes('.github/workflows'))).toEqual([]);
    expect(writes).toEqual([]);
  });

  await chapter('No plan handoff: no plan, no work item, no switch-to-plan control', async () => {
    expect(await adminDb.workItem.count({ where: { projectId: project.id } })).toBe(0);
    expect(await adminDb.plan.count({ where: { projectId: project.id } })).toBe(0);
    await page.goto('/workbench');
    await page.goto(typeHref);
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByText(/switch to plan|plan card|structure panel/i)).toHaveCount(0);
  });

  await chapter(
    'A several-destination success turns the app shell on, exactly "true"',
    async () => {
      await succeedJob(page, jobId, 'internal_tool', true);
      const entry = await appShellEntry(row.id);
      expect(entry).toMatchObject({ value: 'true', isSecret: false });
    },
  );
});

test('a multi-tenant idea built directly anyway reads mvp, and a one-destination success sets no app-shell entry', async ({
  page,
  chapter,
}) => {
  const account = await signUpAs(page, 'build-directly-multi@example.com');
  setOrgBillingState(account.organizationId, paidOrgState({ balance: 100_000 }));

  await chapter('Plan leads, and the quiet link still builds directly', async () => {
    await pickBuild(page, MULTI, false);
    await landedOnBuildPage(page);
    await expect
      .poll(async () => (await counts(account.workspaceId)).records, { timeout: 60_000 })
      .toBe(1);
  });

  const { rows, record } = await launched(account);
  const row = rows[0]!;
  expect(rows).toHaveLength(1);
  expect(row.hostingUseCase).toBe('mvp');
  expect(record.hostingUseCase).toBe('mvp');
  expect(row.hostingUseCase).not.toBe('planned_product');
  expect(row.seedSource).toBe(
    matchBuildDirectlyStarter(MULTI, await seedRegistryService.listActiveEntries()).key,
  );

  await chapter('One destination leaves the entry unset, never written false', async () => {
    await succeedJob(page, record.generationJobId!, 'mvp', false);
    expect(await appShellEntry(row.id)).toBeNull();
    expect(
      await adminDb.environmentConfigEntry.count({ where: { name: 'APP_SHELL_ENABLED' } }),
    ).toBe(0);
  });
});

for (const [label, state, headingKey, bodyKey] of [
  ['no credit', () => freeOrgState(0), 'noCredit', 'noCredit'],
  ['an exhausted budget', () => paidOrgState({ balance: 0 }), 'exhausted', 'exhausted'],
] as const) {
  test(`${label} refuses Build it directly from both entrances and creates nothing`, async ({
    page,
    chapter,
  }) => {
    const account = await signUpAs(
      page,
      `build-directly-refused-${headingKey.toLowerCase()}@example.com`,
    );
    setOrgBillingState(account.organizationId, state());
    const words = en.choice.blocked[headingKey];
    const refusal = en.build.refusal[bodyKey];

    await chapter(
      'The onboarding entrance shows the Blocked notice and Make a plan works',
      async () => {
        await pickBuild(page, OWN_USE, true);
        await page.waitForURL(
          (url) => url.pathname === '/onboarding' && url.searchParams.has('blocked'),
        );
        const main = page.getByRole('main');
        await expect(main.getByText(refusal)).toBeVisible();
        await expect(main.getByText(words.heading, { exact: true })).toBeVisible();
        await expect(page.getByRole('link', { name: en.choice.plan })).toBeVisible();
        expect(await main.innerText()).not.toMatch(/prototype|原型/i);
        expect(await counts(account.workspaceId)).toEqual(NOTHING);
        expect(readAppKeysJournal()).toEqual([]);
      },
    );

    await chapter(
      'The create-project question reopens with the refusal and Build disabled',
      async () => {
        const pick = await recordPick(account, OWN_USE, false);
        await page.goto(`/onboarding/build/${pick.id}`);
        await page.waitForURL((url) => url.searchParams.get('createProjectChoice') === pick.id);
        await expect(page.getByRole('dialog').getByText(refusal)).toBeVisible();
        await expect(page.getByRole('button', { name: en.choice.build })).toBeDisabled();
        await expect(page.getByRole('link', { name: en.choice.plan })).toBeEnabled();
        expect(await counts(account.workspaceId)).toEqual(NOTHING);
      },
    );
  });
}

test('a refused mint leaves one stated failure, and visiting the address again retries into one of everything', async ({
  page,
  chapter,
}) => {
  const account = await signUpAs(page, 'build-directly-mint@example.com');
  setOrgBillingState(account.organizationId, paidOrgState({ balance: 100_000 }));
  const pick = await recordPick(account, OWN_USE, true);

  await chapter('The mint is refused: a failed record, no key, no established row', async () => {
    refuseAppKeyMint();
    await page.goto(`/onboarding/build/${pick.id}`);
    await landedOnBuildPage(page);
    await expect
      .poll(
        async () =>
          (await adminDb.buildRecord.findFirst({ where: { choiceId: pick.id } }))?.outcome,
      )
      .toBe('failed');
    const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: pick.id } });
    expect(record.failureCode).toBeTruthy();
    expect(record.failureMessage).toBeTruthy();
    expect(record.generationJobId).toBeNull();
    const project = await adminDb.project.findFirstOrThrow({
      where: { workspaceId: account.workspaceId, kind: 'build_directly' },
    });
    expect(
      await adminDb.projectRepo.count({
        where: { projectId: project.id, state: { in: ['created', 'connected'] } },
      }),
    ).toBe(0);
    expect(await adminDb.generationJob.count()).toBe(0);
    // The seam journals the refused POST itself; there was no key, so there is no revoke.
    expect(readAppKeysJournal().filter((e) => e.method === 'DELETE')).toEqual([]);
  });

  await chapter(
    'The mint answers again: the same address retries into one of everything',
    async () => {
      clearAppKeyMintRefusal();
      await page.goto(`/onboarding/build/${pick.id}`);
      await landedOnBuildPage(page);
      await expect
        .poll(
          async () =>
            (await adminDb.buildRecord.findFirst({ where: { choiceId: pick.id } }))?.outcome,
        )
        .toBe('launched');
      expect(await counts(account.workspaceId)).toEqual({
        buildDirectlyProjects: 1,
        repositories: 1,
        jobs: 1,
        records: 1,
      });
      const record = await adminDb.buildRecord.findFirstOrThrow({ where: { choiceId: pick.id } });
      expect(record).toMatchObject({
        outcome: 'launched',
        failureCode: null,
        failureMessage: null,
      });
    },
  );
});

test('submitting the same recorded choice twice, then reloading, leaves one of everything', async ({
  page,
  chapter,
}) => {
  const account = await signUpAs(page, 'build-directly-double@example.com');
  setOrgBillingState(account.organizationId, paidOrgState({ balance: 100_000 }));
  const pick = await recordPick(account, OWN_USE, true);

  await chapter('Two navigations at once, then a reload after they resolved', async () => {
    const second = await page.context().newPage();
    await Promise.all([
      page.goto(`/onboarding/build/${pick.id}`),
      second.goto(`/onboarding/build/${pick.id}`),
    ]);
    await landedOnBuildPage(page);
    await landedOnBuildPage(second);
    await second.close();
    await page.goto(`/onboarding/build/${pick.id}`);
    await landedOnBuildPage(page);
    await expect
      .poll(
        async () =>
          (await adminDb.buildRecord.findFirst({ where: { choiceId: pick.id } }))?.outcome,
      )
      .toBe('launched');
    expect(await counts(account.workspaceId)).toEqual({
      buildDirectlyProjects: 1,
      repositories: 1,
      jobs: 1,
      records: 1,
    });
    expect(readAppKeysJournal().filter((e) => e.method === 'POST')).toHaveLength(1);
  });
});

test('in zh the refusal reads in the catalogue words, with no raw keys and no "Prototype" anywhere', async ({
  page,
  chapter,
}) => {
  const account = await signUpAs(page, 'build-directly-zh@example.com');
  setOrgBillingState(account.organizationId, freeOrgState(0));

  await chapter('The no-credit refusal in zh', async () => {
    await setReaderLanguage(page, account.email, 'zh');
    await carryIdea(page, OWN_USE);
    await page.getByRole('button', { name: zh.choice.build }).click();
    await page.waitForURL(
      (url) => url.pathname === '/onboarding' && url.searchParams.has('blocked'),
      {
        timeout: 150_000,
      },
    );
    const main = page.getByRole('main');
    await expect(main.getByText(zh.build.refusal.noCredit)).toBeVisible();
    await expect(main.getByText(zh.choice.blocked.noCredit.heading)).toBeVisible();
    await expect(page.getByRole('link', { name: zh.choice.plan })).toBeVisible();
    await assertNoRawKeys(page, 'the zh Blocked notice');
    expect(await page.getByRole('main').innerText()).not.toMatch(/prototype|原型/i);
    expect(await counts(account.workspaceId)).toEqual(NOTHING);
  });
});
