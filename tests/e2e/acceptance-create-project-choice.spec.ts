import type { Page, Route } from '@playwright/test';
import { test, expect } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { POST_AUTH_LANDING, signUp } from './_helpers/shell-session';
import { isLandedWorkbenchUrl } from './_helpers/workbench-landing';
import { actionWrite } from './_helpers/authoritative-signal';
import {
  assertNoRawKeys,
  htmlLang,
  msg,
  saveAccountLanguageInSettings,
} from './_helpers/i18n-walk';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';

/**
 * STORY MOTIR-8360 — the create-project question (Subtask MOTIR-13111), walked as the
 * story's acceptance receipt.
 *
 *  1. Create project in the project dropdown asks what the person wants to build. An
 *     own-use idea leads with Build it directly (a button, Make a plan a link); a
 *     multi-tenant idea is the mirror; an idea with no signal shows both equally. Nothing
 *     is recorded and nothing proceeds until a pick.
 *  2. The override: the pick is recorded with no project, and the redirect is the build-path
 *     address keyed by the row's id.
 *  3. One injected 500 shows the Record error; Retry records the pick.
 *  4. Make a plan: a new regular project becomes active and discovery opens.
 *  5. A refused build reopens the question with the Blocked notice.
 *  6. Skip: no record, the shipped modal makes a regular project.
 *  7. The same question under zh.
 *
 * Every wait is a response, a committed-state read or a rendered element.
 */

const EMAIL = 'create-project-choice-walk@example.com';
const OWN_USE = 'a booking page for my dog-walking business';
const MULTI =
  'a booking platform many dog-walking businesses use to take bookings from their own customers';
const NO_SIGNAL = 'thing';

test.beforeEach(async () => {
  await resetDatabase();
});
test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const en = (key: string) => msg('en', key);
const zh = (key: string) => msg('zh', key);

async function openQuestion(page: Page, t: (key: string) => string) {
  await page.getByRole('button', { name: t('shell.projectSwitcher.switch') }).click();
  await page
    .getByRole('button', { name: t('shell.project.create') })
    .first()
    .click();
  await expect(
    page.getByRole('textbox', { name: t('onboarding.createProjectQuestion.prompt') }),
  ).toBeVisible();
}

const promptBox = (page: Page, t: (key: string) => string) =>
  page.getByRole('textbox', { name: t('onboarding.createProjectQuestion.prompt') });

async function expectNoMarkers(page: Page) {
  const text = await page.getByRole('dialog').evaluate((dialog) => {
    const names = [...dialog.querySelectorAll('[aria-label],[title]')].map(
      (el) => `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''}`,
    );
    return `${dialog.textContent ?? ''} ${names.join(' ')}`;
  });
  expect(text).not.toMatch(/recommended|suggested|default|prototype|原型/i);
  expect(text).not.toMatch(/internal tool|\bMVP\b/i);
}

const rows = () => adminDb.onboardingChoice.findMany({ orderBy: { createdAt: 'asc' } });

/** The build path answers a recorded pick by running the launch (MOTIR-13211): it ends as a
 *  refusal recorded on the choice or as a build record, so the pick is the one stable fact. */
async function launchAnswered(choiceId: string) {
  await expect
    .poll(
      async () => {
        const choice = await adminDb.onboardingChoice.findUniqueOrThrow({
          where: { id: choiceId },
        });
        const record = await adminDb.buildRecord.findUnique({ where: { choiceId } });
        return choice.refusalCode !== null || record !== null;
      },
      { timeout: 90_000 },
    )
    .toBe(true);
}

async function goToLanding(page: Page) {
  await page.goto(POST_AUTH_LANDING);
  await page.waitForURL(isLandedWorkbenchUrl, { timeout: 30_000 });
  await expect(page.getByTestId('workbench-page').first()).toBeVisible({ timeout: 30_000 });
}

test('the create-project question: both leads, the override, Make a plan, the record error, the blocked notice, skip and zh', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-8360');
  test.setTimeout(480_000);
  await signUp(page, EMAIL);
  const user = await adminDb.user.findFirstOrThrow({ where: { email: EMAIL } });
  const membership = await adminDb.workspaceMembership.findFirstOrThrow({
    where: { userId: user.id },
  });
  const workspaceId = membership.workspaceId;
  const pathname = () => new URL(page.url()).pathname;

  await chapter(
    'Create project asks what you want to build; an own-use idea leads with Build',
    async () => {
      await openQuestion(page, en);
      await expect(
        page.getByRole('button', { name: en('onboarding.choice.build') }),
      ).toBeDisabled();
      await expect(page.getByRole('button', { name: en('onboarding.choice.plan') })).toBeDisabled();
      await promptBox(page, en).fill(OWN_USE);
      await expect(page.getByRole('button', { name: en('onboarding.choice.build') })).toBeEnabled();
      await expect(page.getByRole('link', { name: en('onboarding.choice.plan') })).toBeVisible();
      await expectNoMarkers(page);
      await beat();
    },
  );

  await chapter(
    'A multi-tenant idea is the mirror, and nothing is recorded or opened',
    async () => {
      await promptBox(page, en).fill(MULTI);
      await expect(page.getByRole('button', { name: en('onboarding.choice.plan') })).toBeVisible();
      await expect(page.getByRole('link', { name: en('onboarding.choice.build') })).toBeVisible();
      await expectNoMarkers(page);
      expect(await rows()).toHaveLength(0);
      await expect(page.getByRole('dialog')).toBeVisible();
      await beat();
    },
  );

  await chapter('No signal shows both choices equally', async () => {
    await promptBox(page, en).fill(NO_SIGNAL);
    await expect(page.getByRole('button', { name: en('onboarding.choice.build') })).toBeEnabled();
    await expect(page.getByRole('button', { name: en('onboarding.choice.plan') })).toBeEnabled();
    await expect(page.getByRole('link', { name: en('onboarding.choice.build') })).toHaveCount(0);
    await beat();
  });

  await chapter(
    'Picking the choice not recommended records that pick with no project',
    async () => {
      await promptBox(page, en).fill(MULTI); // Make a plan leads
      const landing = pathname();
      const write = actionWrite(page, landing, MULTI);
      await page.getByRole('link', { name: en('onboarding.choice.build') }).click();
      expect((await write).status()).toBe(200);
      await expect.poll(async () => (await rows()).length).toBe(1);
      const all = await rows();
      expect(all[0]).toMatchObject({ choice: 'build_directly', ideaText: MULTI, projectId: null });
      expect(all[0]!.userId).toBe(user.id);
      await launchAnswered(all[0]!.id);
      await beat();
    },
  );

  await chapter('A failed record shows the Record error; Retry records the pick', async () => {
    await goToLanding(page);
    await openQuestion(page, en);
    await promptBox(page, en).fill(NO_SIGNAL);
    let failed = false;
    const handler = async (route: Route) => {
      const req = route.request();
      if (!failed && req.method() === 'POST' && req.headers()['next-action']) {
        failed = true;
        return route.fulfill({ status: 500, body: 'injected failure' });
      }
      return route.fallback();
    };
    await page.route('**/*', handler);
    await page.getByRole('button', { name: en('onboarding.choice.build') }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: en('onboarding.choice.error.record') }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: en('onboarding.choice.error.retry') }),
    ).toBeFocused();
    await expect(promptBox(page, en)).toHaveValue(NO_SIGNAL);
    expect(await rows()).toHaveLength(1);
    await page.unroute('**/*', handler);
    await beat();
    const retry = actionWrite(page, new URL(page.url()).pathname, NO_SIGNAL);
    await page.getByRole('button', { name: en('onboarding.choice.error.retry') }).click();
    expect((await retry).status()).toBe(200);
    await expect.poll(async () => (await rows()).length).toBe(2);
    await launchAnswered((await rows())[1]!.id);
    await beat();
  });

  await chapter('Make a plan creates a new active project and opens discovery', async () => {
    await goToLanding(page);
    const projectsBefore = await adminDb.project.count({ where: { workspaceId } });
    const activeBefore = (
      await adminDb.workspaceMembership.findFirstOrThrow({ where: { userId: user.id } })
    ).activeProjectId;
    await openQuestion(page, en);
    await promptBox(page, en).fill(OWN_USE); // Build leads, so Make a plan is the link
    const write = actionWrite(page, new URL(page.url()).pathname, OWN_USE);
    await page.getByRole('link', { name: en('onboarding.choice.plan') }).click();
    expect((await write).status()).toBe(200);
    await page.waitForURL('**/onboarding/discovery');
    const all = await rows();
    expect(all).toHaveLength(3);
    expect(all[2]).toMatchObject({ choice: 'plan', projectId: null, ideaText: OWN_USE });
    expect(await adminDb.project.count({ where: { workspaceId } })).toBe(projectsBefore + 1);
    const activeAfter = (
      await adminDb.workspaceMembership.findFirstOrThrow({ where: { userId: user.id } })
    ).activeProjectId;
    expect(activeAfter).not.toBe(activeBefore);
    await beat();
  });

  await chapter('A refused build reopens the question with the Blocked notice', async () => {
    const seeded = await onboardingChoiceService.createChoice({
      workspaceId,
      projectId: null,
      userId: user.id,
      ideaText: OWN_USE,
      choice: 'build_directly',
    });
    await onboardingChoiceService.recordRefusal(
      seeded.id,
      { code: 'no_credit', message: 'Add credit to your workspace to build directly.' },
      { workspaceId },
    );
    await goToLanding(page);
    // The resolved tab address, so the resolver's redirect cannot drop the query.
    await page.goto(`${pathname()}?createProjectChoice=${seeded.id}`);
    await expect(
      page.getByRole('dialog').getByText('Add credit to your workspace to build directly.'),
    ).toBeVisible();
    await expect(promptBox(page, en)).toHaveValue(OWN_USE);
    await expect(page.getByRole('button', { name: en('onboarding.choice.build') })).toBeDisabled();
    await expect(page.getByRole('link', { name: en('onboarding.choice.plan') })).toBeEnabled();
    await beat();
  });

  await chapter('Skip records nothing and the shipped modal makes a regular project', async () => {
    await goToLanding(page);
    const recorded = (await rows()).length;
    const projectsBefore = await adminDb.project.count({ where: { workspaceId } });
    await openQuestion(page, en);
    await page.getByRole('button', { name: en('onboarding.createProjectQuestion.skip') }).click();
    await page.getByRole('textbox', { name: en('shell.project.nameLabel') }).fill('Roadmap tool');
    await page
      .getByRole('button', { name: en('shell.project.create'), exact: true })
      .last()
      .click();
    await expect(
      page.getByText(en('shell.project.created'), { exact: true }).first(),
    ).toBeVisible();
    expect(await adminDb.project.count({ where: { workspaceId } })).toBe(projectsBefore + 1);
    expect((await rows()).length).toBe(recorded);
    const created = await adminDb.project.findFirstOrThrow({
      where: { workspaceId, name: 'Roadmap tool' },
    });
    expect(
      (await adminDb.workspaceMembership.findFirstOrThrow({ where: { userId: user.id } }))
        .activeProjectId,
    ).toBe(created.id);
    await beat();
  });

  await chapter('The same question in Chinese, every string from the catalogue', async () => {
    await saveAccountLanguageInSettings(page, 'zh');
    await goToLanding(page);
    expect(await htmlLang(page)).toBe('zh');
    await openQuestion(page, zh);
    await promptBox(page, zh).fill(OWN_USE);
    await expect(page.getByRole('button', { name: zh('onboarding.choice.build') })).toBeVisible();
    await expect(page.getByRole('link', { name: zh('onboarding.choice.plan') })).toBeVisible();
    await expect(
      page.getByRole('button', { name: zh('onboarding.createProjectQuestion.skip') }),
    ).toBeVisible();
    await expectNoMarkers(page);
    await assertNoRawKeys(page, 'the create-project question (zh)');
    await beat();
  });
});
