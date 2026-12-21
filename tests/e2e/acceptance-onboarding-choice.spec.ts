import type { Page, Route } from '@playwright/test';
import { test, expect } from './_helpers/acceptance-video';
import { adminDb, db, resetDatabase } from './_helpers/db-reset';
import { signUpToOnboarding } from './_helpers/shell-session';
import { actionWrite } from './_helpers/authoritative-signal';
import { setReaderLanguage } from './_helpers/reader-language';
import { PENDING_IDEA_COOKIE } from '@/lib/onboarding/pendingIdea';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import enMessages from '@/messages/en.json';
import zhMessages from '@/messages/zh.json';

/**
 * STORY MOTIR-8360 — after an idea, the person chooses Build it directly or Make a plan
 * (Subtask MOTIR-13107), walked as the story's acceptance receipt.
 *
 *  1. The entrance with no idea is the shipped default panel; typing an idea and pressing
 *     Start lands on the choice step with that idea in the Idea recap.
 *  2. An own-use idea leads with Build it directly (the primary button; Make a plan a
 *     one-line link). Nothing is recorded and the page has not moved.
 *  3. A multi-tenant idea is the mirror; an idea with no signal is the equal-choice layout.
 *  4. Picking the choice Motir did NOT recommend records that pick, and the redirect is the
 *     build-path address keyed by the row's id (what renders there is the launch story's).
 *  5. The pending state, held behind a gate; one injected 500 and the Record error; Retry.
 *  6. A refusal recorded on a pick and the person returned through `?blocked=`: the notice,
 *     with Make a plan still usable.
 *  7. The same step under zh.
 *
 * Every wait is a response, a committed-state read or a rendered element.
 */

const EMAIL = 'onboarding-choice-walk@example.com';
const OWN_USE = 'a booking page for my dog-walking business';
const MULTI =
  'a booking platform many dog-walking businesses use to take bookings from their own customers';
const NO_SIGNAL = 'thing';

const en = enMessages.onboarding;
const zh = zhMessages.onboarding;

test.beforeEach(async () => {
  await resetDatabase();
});
test.afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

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

async function visibleAndHiddenText(page: Page): Promise<string> {
  return page.getByRole('main').evaluate((main) => {
    const names = [...main.querySelectorAll('[aria-label],[title]')].map(
      (el) => `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''}`,
    );
    return `${main.textContent ?? ''} ${names.join(' ')}`;
  });
}

async function expectNoMarkers(page: Page) {
  const text = await visibleAndHiddenText(page);
  expect(text).not.toMatch(/recommended|suggested|default|prototype|原型/i);
  expect(text).not.toMatch(/internal tool|\bMVP\b/i);
}

const rows = () => adminDb.onboardingChoice.findMany({ orderBy: { createdAt: 'asc' } });

async function counts() {
  // Jobs are counted in THIS person's workspace only: the ledger is shared with
  // every other spec and the platform's own system jobs, which keep running.
  const user = await adminDb.user.findFirstOrThrow({ where: { email: EMAIL } });
  const memberships = await adminDb.workspaceMembership.findMany({
    where: { userId: user.id },
    select: { workspaceId: true },
  });
  const [projects, repos, jobs, tokens] = await Promise.all([
    adminDb.project.count(),
    adminDb.projectRepo.count(),
    adminDb.jobRun.count({ where: { workspaceId: { in: memberships.map((m) => m.workspaceId) } } }),
    adminDb.apiToken.count(),
  ]);
  return { projects, repos, jobs, tokens };
}

test('a person picks how to start after an idea — both leads, the override, the states and zh', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-8360');
  test.setTimeout(420_000);
  await signUpToOnboarding(page, EMAIL);
  const before = await counts();

  await chapter(
    'With no idea the entrance is the shipped panel; Start lands on the choice',
    async () => {
      await expect(page.getByRole('textbox', { name: en.entrance.ideaLabel })).toBeVisible();
      await expect(page.getByRole('button', { name: en.entrance.startCta })).toBeVisible();
      await expect(page.getByRole('link', { name: en.entrance.importProject })).toBeVisible();
      await page.getByRole('textbox', { name: en.entrance.ideaLabel }).fill(OWN_USE);
      await beat();
      await page.getByRole('button', { name: en.entrance.startCta }).click();
      await page.waitForURL((url) => url.pathname === '/onboarding');
      await expect(page.getByRole('button', { name: en.choice.build })).toBeVisible();
      await expect(page.getByRole('group', { name: en.entrance.carriedLabel })).toContainText(
        OWN_USE,
      );
      await beat();
    },
  );

  await chapter(
    'An own-use idea leads with Build it directly, and nothing is recorded',
    async () => {
      await expect(page.getByRole('button', { name: en.choice.build })).toBeVisible();
      await expect(page.getByRole('link', { name: en.choice.plan })).toBeVisible();
      await expect(page.getByRole('button', { name: en.choice.plan })).toHaveCount(0);
      await expectNoMarkers(page);
      expect(await rows()).toHaveLength(0);
      expect(new URL(page.url()).pathname).toBe('/onboarding');
      await beat();
    },
  );

  await chapter('A multi-tenant idea is the mirror: Make a plan leads', async () => {
    await carryIdea(page, MULTI);
    await expect(page.getByRole('group', { name: en.entrance.carriedLabel })).toContainText(MULTI);
    await expect(page.getByRole('button', { name: en.choice.plan })).toBeVisible();
    await expect(page.getByRole('link', { name: en.choice.build })).toBeVisible();
    await expectNoMarkers(page);
    await beat();
  });

  await chapter('An idea with no signal shows both choices equally', async () => {
    await carryIdea(page, NO_SIGNAL);
    const build = page.getByRole('button', { name: en.choice.build });
    const plan = page.getByRole('button', { name: en.choice.plan });
    await expect(build).toBeEnabled();
    await expect(plan).toBeEnabled();
    await expect(page.getByRole('link', { name: en.choice.build })).toHaveCount(0);
    await expect(page.getByRole('link', { name: en.choice.plan })).toHaveCount(0);
    const [b, p] = [await build.boundingBox(), await plan.boundingBox()];
    expect(Math.abs(b!.height - p!.height)).toBeLessThan(2);
    await beat();
  });

  await chapter('Picking the choice Motir did not recommend records that pick', async () => {
    await carryIdea(page, MULTI); // Make a plan leads
    const write = actionWrite(page, '/onboarding', MULTI);
    await page.getByRole('link', { name: en.choice.build }).click();
    expect((await write).status()).toBe(200);
    await page.waitForURL((url) => url.pathname.startsWith('/onboarding/build/'));
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ choice: 'build_directly', ideaText: MULTI });
    expect(new URL(page.url()).pathname).toBe(`/onboarding/build/${all[0]!.id}`);
    // The recorded row carries the idea, the binary choice, the person and the project only.
    const user = await adminDb.user.findFirstOrThrow({ where: { email: EMAIL } });
    expect(all[0]!.userId).toBe(user.id);
    expect(all[0]!.projectId).not.toBeNull();
    expect(await counts()).toEqual(before);
    await beat();
  });

  await chapter(
    'The pending state, then a Record error with Retry, then the pick goes through',
    async () => {
      await carryIdea(page, OWN_USE);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held = true;
      const handler = async (route: Route) => {
        const req = route.request();
        if (req.method() !== 'POST' || !req.headers()['next-action']) return route.fallback();
        if (held) {
          // The first pick's response is held behind the gate, then fails once.
          held = false;
          await gate;
          return route.fulfill({ status: 500, body: 'injected failure' });
        }
        return route.fallback();
      };
      await page.route('**/onboarding', handler);

      // Held: pending.
      await page.getByRole('button', { name: en.choice.build }).click();
      await expect(page.getByRole('button', { name: en.choice.build })).toHaveAttribute(
        'aria-busy',
        'true',
      );
      await expect(page.getByRole('link', { name: en.choice.plan })).toBeDisabled();
      await expect(
        page.getByRole('status').filter({ hasText: en.choice.pending.announce }),
      ).toBeVisible();
      await beat();

      // Released into a failure.
      release();
      await expect(
        page.getByRole('alert').filter({ hasText: en.choice.error.record }),
      ).toBeVisible();
      await expect(page.getByRole('button', { name: en.choice.error.retry })).toBeFocused();
      await expect(page.getByRole('group', { name: en.entrance.carriedLabel })).toContainText(
        OWN_USE,
      );
      expect(await rows()).toHaveLength(1); // only the earlier chapter's row
      expect(new URL(page.url()).pathname).toBe('/onboarding');
      await beat();

      // Retry succeeds.
      const retry = actionWrite(page, '/onboarding', OWN_USE);
      await page.getByRole('button', { name: en.choice.error.retry }).click();
      expect((await retry).status()).toBe(200);
      await page.waitForURL((url) => url.pathname.startsWith('/onboarding/build/'));
      expect(await rows()).toHaveLength(2);
      await page.unroute('**/onboarding', handler);
      await beat();
    },
  );

  await chapter(
    'A refusal brings the person back to a Blocked notice, Make a plan usable',
    async () => {
      const [, refused] = await rows();
      const user = await adminDb.user.findFirstOrThrow({ where: { email: EMAIL } });
      const workspace = await adminDb.workspaceMembership.findFirstOrThrow({
        where: { userId: user.id },
      });
      await onboardingChoiceService.recordRefusal(
        refused!.id,
        { code: 'no_credit', message: 'Add credit to your workspace to build directly.' },
        { workspaceId: workspace.workspaceId },
      );
      await carryIdea(page, OWN_USE);
      await page.goto(`/onboarding?blocked=${refused!.id}`);
      await expect(
        page.getByRole('main').getByText('Add credit to your workspace to build directly.'),
      ).toBeVisible();
      await expect(
        page.getByRole('main').getByText(en.choice.blocked.noCredit.heading),
      ).toBeVisible();
      await expect(page.getByRole('button', { name: en.choice.build })).toBeDisabled();
      await beat();
      const write = actionWrite(page, '/onboarding', OWN_USE);
      await page.getByRole('link', { name: en.choice.plan }).click();
      expect((await write).status()).toBe(200);
      await page.waitForURL('**/onboarding/discovery');
      const all = await rows();
      expect(all).toHaveLength(3);
      expect(all[2]).toMatchObject({ choice: 'plan', ideaText: OWN_USE });
      await beat();
    },
  );

  await chapter('The same step in Chinese', async () => {
    await setReaderLanguage(page, EMAIL, 'zh');
    await carryIdea(page, OWN_USE);
    await expect(page.getByRole('button', { name: zh.choice.build })).toBeVisible();
    await expect(page.getByRole('link', { name: zh.choice.plan })).toBeVisible();
    await expect(page.getByRole('group', { name: zh.entrance.carriedLabel })).toContainText(
      OWN_USE,
    );
    await expectNoMarkers(page);
    await beat();
  });

  await chapter('An empty box still reaches discovery', async () => {
    await setReaderLanguage(page, EMAIL, 'en');
    await page.context().clearCookies({ name: PENDING_IDEA_COOKIE });
    await page.goto('/onboarding');
    await page.getByRole('button', { name: en.entrance.startCta }).click();
    await page.waitForURL('**/onboarding/discovery');
    await beat();
  });
});
