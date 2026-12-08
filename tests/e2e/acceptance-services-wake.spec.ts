// Acceptance E2E — a sleeping service is woken when work arrives for it, and the
// person waits instead of failing (Story MOTIR-12567 · Subtask MOTIR-12669).
//
// THE RECORDED WALK, three chapters a person can watch:
//   1. The plan screen, with Motir AI's conversation service asleep. The Planning
//      tab draws its own empty state, not an error. A question asked from the
//      project conversation waits while the service starts — the rail says Motir
//      AI is starting up once the wait passes eight seconds — and then the answer
//      lands, with no error line and no failed request.
//   2. An agent's terminal, with the relay asleep. The panel connects on the first
//      try, and its ticket's sixty seconds start after the relay answered, not
//      when the request began. A second open finds the relay awake: no second
//      raise, and no wait.
//   3. A service that never starts. After the hold's bound the rail shows the
//      starting-up try-again sentence with Try again, never the generic failure;
//      once the service answers, Try again lands the answer.
//
// THE SEAM. The lane runs no ECS and nothing that sleeps, so the REAL wake service
// and hold run in the web server against the fake sleeping services
// (`lib/test-fake-sleeping-services.ts`): one state file this spec writes
// (`_helpers/fake-sleeping-services.ts`) answers the wake's ECS calls and the
// hold's health probes. The wake's own guarantees (one raise for many callers,
// 0 → 1 only, one log line per wake) belong to the units and the story's
// integration gate (`tests/integration/wake/`); this spec asserts what only a
// browser sees.
//
// DETERMINISM (the coding convention § E2E): every wait is a response, a rendered
// state, or a read of the fake's own record. `beat()` / `chapter()` are PACING
// only, after the assertion that proved the state.
import { readFileSync, writeFileSync } from 'node:fs';
import type { Locator, Page, Response } from '@playwright/test';
import { test, expect, FIRST_PAINT_MS } from './_helpers/acceptance-video';
import { adminDb, db } from './_helpers/db-reset';
import { signIn } from './_helpers/shell-session';
import { seedMyAgents, type MyAgentsSeed } from './_helpers/my-agents-seed';
import {
  asleep,
  resetSleepingServices,
  sleepingRecord,
  sleepingState,
  startsAnswering,
} from './_helpers/fake-sleeping-services';
import { emptyState, openPlanningTab } from './_helpers/plan-progress-harness';
import { withPlanningOverlay } from '@/lib/planning/launcher';
import { STARTING_UP_AFTER_MS } from '@/lib/planning/submitStartingUp';
import { WAKE_BOUND_MS } from '@/lib/services/serviceWakeHoldService';
import type { AiJobsFixture, AskJobOutcome } from '@/lib/test-ai-jobs-mock';
import en from '@/messages/en.json';

// The never-answers chapter waits the hold's REAL bound (a constant, not an env),
// so the test's own budget sits well above it.
test.describe.configure({ timeout: 6 * 60_000 });

const conversation = en.planningWorkspace.conversation;
const STARTING_UP = conversation.progress.starting;
const TRY_AGAIN_SENTENCE = conversation.error.unavailable;
const GENERIC_FAILURE = conversation.error.body;
const panelCopy = en.myAgents.panel;

/** Long enough to cross the starting-up threshold once, short enough to watch. */
const CONVERSATION_STARTS_AFTER_MS = 12_000;
const RELAY_STARTS_AFTER_MS = 5_000;
/** The ticket's nominal life is 60 s; at least this much must remain after the relay answered. */
const TICKET_LIFE_FLOOR_MS = 50_000;

// ── The motir-ai jobs boundary ───────────────────────────────────────────────

const JOBS_FIXTURE =
  process.env['MOTIR_AI_JOBS_FIXTURE_PATH'] ?? '/tmp/motir-acceptance-ai-jobs-fixture.json';

function readJobsFixture(): AiJobsFixture {
  try {
    return JSON.parse(readFileSync(JOBS_FIXTURE, 'utf8')) as AiJobsFixture;
  } catch {
    return {};
  }
}

function queueAsk(outcome: AskJobOutcome): void {
  const f = readJobsFixture();
  f.ask = [...(f.ask ?? []), outcome];
  writeFileSync(JOBS_FIXTURE, JSON.stringify(f, null, 2));
}

const askSubmits = () =>
  (readJobsFixture().submitted ?? []).filter((s) => s.kind === 'ask_project');

async function stubAiAccess(page: Page): Promise<void> {
  await page.route('**/api/ai/access', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        applicable: false,
        organizationId: null,
        organizationName: null,
        canManageBilling: false,
        hasPaidAiPlan: false,
        balance: 0,
        tierName: null,
        tierAllotment: null,
        renewsAt: null,
      }),
    }),
  );
}

// ── Locators ─────────────────────────────────────────────────────────────────

const workspace = (page: Page) => page.getByRole('dialog', { name: /plan/i });
const rail = (page: Page) => page.getByRole('complementary', { name: 'Motir AI' });
const composer = (page: Page) => rail(page).getByRole('textbox');
const railAlert = (page: Page) => rail(page).getByRole('alert');
const tryAgain = (page: Page) => rail(page).getByRole('button', { name: conversation.retry });

/** The agent panel, scoped to the live subtree (`main`). */
const panel = (page: Page): Locator => page.getByRole('main').getByTestId('agent-panel');
const connWord = (page: Page): Locator => panel(page).getByTestId('agent-conn');
const screen = (page: Page): Locator =>
  panel(page).getByTestId('agent-terminal').locator('.xterm-rows');
const rowOf = (page: Page, name: string): Locator =>
  page.getByRole('table').getByTestId('agent-row').filter({ hasText: name });

// ── Steps ────────────────────────────────────────────────────────────────────

const isAsk = (r: Response) =>
  new URL(r.url()).pathname === '/api/ai/ask' && r.request().method() === 'POST';
const isSettle = (r: Response) =>
  new URL(r.url()).pathname === '/api/ai/ask/settle' && r.request().method() === 'POST';
const isTicket = (r: Response) =>
  r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/terminal-ticket');

async function openProjectThread(page: Page): Promise<void> {
  await page.goto(withPlanningOverlay('/roadmap', { kind: 'project' }));
  await expect(workspace(page)).toBeVisible({ timeout: FIRST_PAINT_MS });
  await expect(composer(page)).toBeVisible();
}

/** Call the app's API from the page, so the request carries the browser's cookies. */
async function api(
  page: Page,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  return page.evaluate(
    async ({ method, url, body }) => {
      const res = await fetch(url, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json: unknown = text;
      try {
        json = JSON.parse(text);
      } catch {
        // not JSON — kept as text for the assertion message
      }
      return { status: res.status, json };
    },
    { method, url, body },
  );
}

/** A running agent, through the same door the My agents page uses. */
async function createRunningAgent(page: Page, seed: MyAgentsSeed, name: string): Promise<string> {
  const base = `/api/projects/${seed.projectIdentifier}/instances`;
  const res = await api(page, 'POST', base, { name, profileId: 'claude' });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const { instance } = res.json as { instance: { id: string } };
  await expect
    .poll(
      async () => {
        const list = await api(page, 'GET', base);
        const rows = (list.json as { instances: Array<{ id: string; state: string }> }).instances;
        return rows.find((row) => row.id === instance.id)?.state;
      },
      { timeout: 30_000 },
    )
    .toBe('running');
  return instance.id;
}

test.beforeEach(() => {
  resetSleepingServices();
  writeFileSync(JOBS_FIXTURE, JSON.stringify({ ask: [], plan: [], submitted: [] }, null, 2));
});

test.afterEach(() => {
  // Every other spec in the lane finds every service awake.
  resetSleepingServices();
});

test.afterAll(async () => {
  await db.$disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────

test('a sleeping service is woken and the person waits instead of failing', async ({
  page,
  chapter,
  beat,
  acceptanceStory,
}) => {
  acceptanceStory('MOTIR-12567');

  // The page's request ledger and uncaught errors, for the whole walk.
  const serverErrors: { url: string; status: number }[] = [];
  page.on('response', (r) => {
    if (r.status() >= 500)
      serverErrors.push({ url: new URL(r.url()).pathname, status: r.status() });
  });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const seed = await seedMyAgents(Date.now().toString(36));
  await adminDb.project.update({
    where: { id: seed.projectId },
    data: { onboardingRanAt: new Date() },
  });
  await stubAiAccess(page);
  await signIn(page, seed.email, seed.password);

  await chapter(
    'The plan screen while Motir AI sleeps — its own empty state, no error',
    async () => {
      asleep('conversation', { answersAfterMs: CONVERSATION_STARTS_AFTER_MS });
      await openPlanningTab(page);
      await expect(emptyState(page)).toBeVisible({ timeout: FIRST_PAINT_MS });
      await expect(page.getByRole('main').getByText(GENERIC_FAILURE)).toHaveCount(0);
      await beat();
    },
  );

  const QUESTION = 'What is still open in this project?';
  const ANSWER = 'Nothing is blocked yet: this project has no work items open.';

  await chapter(
    'Ask while Motir AI starts up — the rail says so, then the answer lands',
    async () => {
      queueAsk({ intent: 'ask', answer: ANSWER, citations: [] });
      await openProjectThread(page);
      // Opening the conversation may already have woken it; put it back to sleep so
      // the question is what wakes it, and the wait is the question's.
      asleep('conversation', { answersAfterMs: CONVERSATION_STARTS_AFTER_MS });

      const asked = page.waitForResponse(isAsk, { timeout: WAKE_BOUND_MS });
      const settled = page.waitForResponse(isSettle, { timeout: WAKE_BOUND_MS });
      await composer(page).fill(QUESTION);
      await rail(page).getByRole('button', { name: conversation.send }).click();

      // THE LOADING STATE: past the threshold, still waiting, the rail says so.
      await expect(rail(page).getByText(STARTING_UP).first()).toBeVisible({
        timeout: STARTING_UP_AFTER_MS + 5_000,
      });
      expect(askSubmits(), 'no job is posted while conversation sleeps').toHaveLength(0);
      await beat();

      const askRes = await asked;
      expect(askRes.status(), await askRes.text()).toBe(200);
      const answeredBy = Date.now();
      expect((await settled).status()).toBe(200);
      await expect(rail(page).getByText(ANSWER).first()).toBeVisible();
      await expect(rail(page).getByText(STARTING_UP)).toHaveCount(0);
      await expect(railAlert(page)).toHaveCount(0);

      // The fake: raised 0 → 1 once, answering since, and the one job posted after that.
      const record = sleepingRecord('conversation')!;
      expect(record, JSON.stringify(sleepingState())).toMatchObject({ desired: 1, raises: 1 });
      expect(record.firstAnsweredAt).not.toBeNull();
      expect(record.firstAnsweredAt! - record.raisedAt!).toBeGreaterThanOrEqual(
        CONVERSATION_STARTS_AFTER_MS,
      );
      expect(answeredBy).toBeGreaterThanOrEqual(record.firstAnsweredAt!);
      expect(askSubmits()).toHaveLength(1);
      await beat();
    },
  );

  await chapter(
    'Open an agent’s terminal while the relay sleeps — it connects first try',
    async () => {
      await page.keyboard.press('Escape');
      await createRunningAgent(page, seed, 'wake-agent');
      await page.getByRole('link', { name: 'My agents' }).click();
      await expect(page.getByRole('heading', { name: en.myAgents.title })).toBeVisible();
      await expect(rowOf(page, 'wake-agent')).toHaveAttribute('data-state', 'running');

      asleep('relay', { answersAfterMs: RELAY_STARTS_AFTER_MS });
      let tickets = 0;
      page.on('request', (req) => {
        if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/terminal-ticket'))
          tickets += 1;
      });
      const ticketed = page.waitForResponse(isTicket, { timeout: WAKE_BOUND_MS });
      await rowOf(page, 'wake-agent').click();
      await expect(connWord(page)).toHaveText(panelCopy.conn.connecting);
      await beat();

      const ticketRes = await ticketed;
      expect(ticketRes.status(), await ticketRes.text()).toBe(200);
      const { expiresAt } = (await ticketRes.json()) as { expiresAt: string };
      await expect(connWord(page)).toHaveText(panelCopy.conn.live, { timeout: 30_000 });
      await expect(screen(page)).toContainText('~/workspace$');
      await expect(panel(page).getByText(panelCopy.terminalStarting)).toHaveCount(0);
      expect(tickets, 'the ticket was asked for once').toBe(1);

      const relay = sleepingRecord('relay')!;
      expect(relay, JSON.stringify(sleepingState())).toMatchObject({ desired: 1, raises: 1 });
      expect(relay.firstAnsweredAt).not.toBeNull();
      // The ticket's sixty seconds started after the relay answered.
      expect(new Date(expiresAt).getTime() - relay.firstAnsweredAt!).toBeGreaterThanOrEqual(
        TICKET_LIFE_FLOOR_MS,
      );
      await beat();
    },
  );

  await chapter('Open it again — the relay is awake, so nothing waits', async () => {
    const ticketed = page.waitForResponse(isTicket);
    await page.reload();
    const ticketRes = await ticketed;
    expect(ticketRes.status()).toBe(200);
    // No wake: the ticket answers well inside the relay's own start time.
    expect(ticketRes.request().timing().responseEnd).toBeLessThan(RELAY_STARTS_AFTER_MS);
    await expect(connWord(page)).toHaveText(panelCopy.conn.live, { timeout: 30_000 });
    expect(sleepingRecord('relay')!.raises, 'no second raise').toBe(1);
    await beat();
  });

  const RETRY_ANSWER = 'Motir AI is up: still nothing is blocked.';

  await chapter(
    'Motir AI never starts — the rail says try again, and Try again works',
    async () => {
      await openProjectThread(page);
      asleep('conversation', { neverAnswers: true });

      const asked = page.waitForResponse(isAsk, { timeout: WAKE_BOUND_MS + 30_000 });
      await composer(page).fill('Is anything blocked now?');
      await rail(page).getByRole('button', { name: conversation.send }).click();
      await expect(rail(page).getByText(STARTING_UP).first()).toBeVisible({
        timeout: STARTING_UP_AFTER_MS + 5_000,
      });

      // THE ERROR STATE, waited on the rendered line, after the hold's real bound.
      await expect(railAlert(page).filter({ hasText: TRY_AGAIN_SENTENCE })).toBeVisible({
        timeout: WAKE_BOUND_MS + 30_000,
      });
      const askRes = await asked;
      expect(askRes.status()).toBe(502);
      expect(((await askRes.json()) as { code: string }).code).toBe('MOTIR_AI_UNAVAILABLE');
      await expect(tryAgain(page)).toBeVisible();
      await expect(rail(page).getByText(GENERIC_FAILURE)).toHaveCount(0);
      expect(askSubmits(), 'no job was posted to a service that never answered').toHaveLength(1);
      await beat();

      startsAnswering('conversation');
      queueAsk({ intent: 'ask', answer: RETRY_ANSWER, citations: [] });
      const retried = page.waitForResponse(isAsk, { timeout: WAKE_BOUND_MS });
      await tryAgain(page).click();
      expect((await retried).status()).toBe(200);
      await expect(rail(page).getByText(RETRY_ANSWER).first()).toBeVisible({ timeout: 30_000 });
      await expect(railAlert(page).filter({ hasText: TRY_AGAIN_SENTENCE })).toHaveCount(0);
      expect(sleepingRecord('conversation')).toMatchObject({ desired: 1 });
      expect(askSubmits()).toHaveLength(2);
      await beat();
    },
  );

  // The ledger: the one retryable refusal the never-answers chapter provoked, and
  // nothing else; no uncaught error in the page.
  expect(serverErrors).toEqual([{ url: '/api/ai/ask', status: 502 }]);
  expect(pageErrors).toEqual([]);
});
