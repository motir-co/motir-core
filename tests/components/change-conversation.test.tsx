// @vitest-environment happy-dom
// MOTIR-13584 — the Change conversation over stubbed routes and a fake clock.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { DirectChangeThreadReadDto, DirectChangeTurnDto } from '@/lib/dto/directChangeThread';
import { STALL_MS } from '@/lib/hooks/useGeneratingPlanPoll';
import { POLL_MS } from '@/lib/live/sources/planPollSource';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { renderWithIntl } from '../helpers/renderWithIntl';

// The run status turn the conversation mounts reads the page again through the router.
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { ChangeConversation } from '@/app/(authed)/apps/_components/ChangeConversation';
import { PROJECT_TYPE_SETTINGS_HREF } from '@/app/(authed)/apps/_components/ChangeScopeRefusalTurn';
import { READER_WAIT_MS } from '@/app/(authed)/apps/_components/useChangeConversation';

const copy = en.apps.change;
const NOW = Date.parse('2026-12-27T10:00:00.000Z');

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  signal: AbortSignal;
  answer: (json: unknown) => Promise<void>;
  refuse: (status: number, json?: unknown) => Promise<void>;
  drop: () => Promise<void>;
}
let calls: Call[];
/** Lets an abandoned call answer late, so the order guard is what drops it. */
let abortRejects: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  calls = [];
  abortRejects = true;
  vi.stubGlobal(
    'fetch',
    (url: string, init: { signal: AbortSignal; method?: string; body?: string }) =>
      new Promise((resolve, reject) => {
        const settle = (run: () => void) =>
          act(async () => {
            run();
            await vi.advanceTimersByTimeAsync(0);
          });
        init.signal.addEventListener('abort', () => {
          if (abortRejects) reject(new Error('aborted'));
        });
        calls.push({
          url,
          method: init.method ?? 'GET',
          body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null,
          signal: init.signal,
          answer: (json) => settle(() => resolve({ ok: true, json: async () => json })),
          refuse: (status, json = {}) =>
            settle(() => resolve({ ok: false, status, json: async () => json })),
          drop: () => settle(() => reject(new Error('network'))),
        });
      }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

let seq = 0;
const turn = (over: Partial<DirectChangeTurnDto>): DirectChangeTurnDto => ({
  id: `turn-${++seq}`,
  sequenceNumber: seq,
  role: 'assistant',
  kind: 'message',
  text: '',
  questions: [],
  outOfScope: [],
  jobId: null,
  createdAt: new Date(NOW).toISOString(),
  ...over,
});
const person = (text: string, over: Partial<DirectChangeTurnDto> = {}) =>
  turn({ role: 'user', text, jobId: 'job-1', ...over });
const question = () =>
  turn({
    kind: 'clarifying_question',
    text: 'Which date? Who sets it?',
    questions: [
      {
        text: 'Which date should an invoice carry?',
        suggestedAnswers: ['A due date', 'A paid date'],
      },
      { text: 'Who sets it?', suggestedAnswers: [] },
    ],
  });
const summary = (text = 'Add a due date to every invoice.') =>
  turn({ kind: 'change_summary', text });
const thread = (
  turns: DirectChangeTurnDto[],
  over: Partial<DirectChangeThreadReadDto> = {},
): DirectChangeThreadReadDto => ({
  thread: { id: turns.length ? 'thread-1' : null, turns },
  runningChange: null,
  canSend: true,
  appExpired: false,
  confirmableSummaryTurnId: null,
  ...over,
});

const mount = (canDeploy = true, appExpired = false) =>
  renderWithIntl(
    <ChangeConversation
      projectId="proj 1"
      canDeploy={canDeploy}
      appExpired={appExpired}
      buildRecordId="build-1"
      initialChangeRun={null}
    />,
  );
/** Mount and answer the thread read. */
async function open(view: DirectChangeThreadReadDto, canDeploy = true, appExpired = false) {
  const utils = mount(canDeploy, appExpired);
  await calls[0]!.answer(view);
  return utils;
}
const region = () => screen.getByTestId('change-conversation');
const field = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const sendButton = () =>
  screen.getByRole('button', { name: copy.composer.send }) as HTMLButtonElement;
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const press = (button: HTMLElement) => act(async () => void fireEvent.click(button));
const tick = (ms = POLL_MS) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const posts = (path: string) => calls.filter((c) => c.method === 'POST' && c.url === path);
const turnsDrawn = () =>
  Array.from(screen.getByRole('log').querySelectorAll('[data-turn]')).map(
    (el) => `${el.getAttribute('data-turn')}:${el.getAttribute('data-kind') ?? ''}`,
  );

describe('reading the thread', () => {
  it('shows the loading state while the read is out, and never the empty conversation', async () => {
    mount();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/apps/change?projectId=proj%201');
    expect(calls[0]!.method).toBe('GET');
    expect(region().getAttribute('aria-busy')).toBe('true');
    const loading = screen.getByTestId('change-conversation-loading');
    expect(loading.getAttribute('role')).toBe('status');
    expect(loading.textContent).toContain(copy.loading);
    // Nothing in the skeleton moves, with or without a motion preference.
    expect(loading.innerHTML).not.toContain('animate-');
    expect(screen.queryByRole('log')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText(copy.opening)).toBeNull();
  });

  it('is a labelled section under its own h2, with a polite labelled log', async () => {
    await open(thread([]));
    const heading = screen.getByRole('heading', { name: copy.title });
    expect(heading.tagName).toBe('H2');
    expect(region().tagName).toBe('SECTION');
    expect(region().getAttribute('aria-labelledby')).toBe(heading.id);
    expect(region().getAttribute('aria-busy')).toBeNull();
    expect(screen.getByText(copy.help).id).toBe(region().getAttribute('aria-describedby'));
    const log = screen.getByRole('log');
    expect(log.getAttribute('aria-live')).toBe('polite');
    expect(log.getAttribute('aria-labelledby')).toBe(heading.id);
  });

  it('renders the persisted turns in their sequence order, whatever order they arrive in', async () => {
    const first = person('Add a due date.');
    const asked = question();
    const answered = person('A due date');
    const stated = summary();
    await open(thread([stated, first, answered, asked]));
    expect(turnsDrawn()).toEqual([
      'assistant:opening',
      'user:',
      'assistant:clarifying_question',
      'user:',
      'assistant:change_summary',
    ]);
    expect(screen.getByText('Add a due date.')).toBeTruthy();
    // An answered question is a record: it offers no answers and is not waiting.
    expect(screen.queryByRole('button', { name: 'A due date' })).toBeNull();
    expect(screen.queryByText(copy.question.waiting)).toBeNull();
  });

  it('shows the read error with Try again, and reads the thread again where the page stands', async () => {
    mount();
    await calls[0]!.refuse(500);
    expect(screen.getByText(copy.loadError.title)).toBeTruthy();
    expect(screen.getByText(copy.loadError.body)).toBeTruthy();
    expect(screen.queryByRole('log')).toBeNull();
    expect(screen.queryByText(copy.opening)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();

    await press(screen.getByRole('button', { name: copy.loadError.retry }));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe(calls[0]!.url);
    await calls[1]!.answer(thread([person('Add a due date.'), summary()]));
    expect(screen.queryByText(copy.loadError.title)).toBeNull();
    expect(screen.getByText('Add a due date to every invoice.')).toBeTruthy();
  });

  it('draws a kind it does not know as a plain Motir turn with its text', async () => {
    await open(thread([turn({ kind: 'later_kind' as never, text: 'Something new.' })]));
    expect(turnsDrawn()).toEqual(['assistant:opening', 'assistant:later_kind']);
    expect(screen.getByText('Something new.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: copy.summary.confirm })).toBeNull();
  });
});

describe('the empty conversation', () => {
  it('shows the opening line, the composer and three starter prompts, with Send off', async () => {
    await open(thread([]));
    expect(screen.getByText(copy.opening)).toBeTruthy();
    expect(field().labels?.[0]?.textContent).toBe(copy.composer.placeholder);
    expect(screen.getByText(copy.composer.helper)).toBeTruthy();
    const starters = within(screen.getByRole('group', { name: copy.starters.label }));
    expect(starters.getAllByRole('button').map((b) => b.textContent)).toEqual([
      copy.starters.addField,
      copy.starters.addScreen,
      copy.starters.reword,
    ]);
    expect(sendButton().disabled).toBe(true);
    type('   ');
    expect(sendButton().disabled).toBe(true);
    type(' Add a due date. ');
    expect(sendButton().disabled).toBe(false);
  });

  it('prefills the draft from a starter prompt and sends nothing', async () => {
    await open(thread([]));
    await press(screen.getByRole('button', { name: copy.starters.addScreen }));
    expect(field().value).toBe(copy.starters.addScreen);
    expect(sendButton().disabled).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe('asking for a change', () => {
  it('sends one turn, thinks until Motir answers, then asks, answers and confirms', async () => {
    await open(thread([]));
    type('Add a due date.');
    await press(sendButton());
    // A second press, and an Enter, while the send is out do nothing.
    await press(sendButton());
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(posts('/api/apps/change')).toHaveLength(1);
    expect(posts('/api/apps/change')[0]!.body).toEqual({
      projectId: 'proj 1',
      text: 'Add a due date.',
    });
    expect(sendButton().disabled).toBe(true);

    const sent = person('Add a due date.');
    await calls[1]!.answer({ jobId: 'job-1', turn: sent });
    expect(turnsDrawn()).toEqual(['assistant:opening', 'user:', 'thinking:']);
    const thinking = screen.getByRole('status');
    expect(thinking.textContent).toContain(copy.thinking);
    // The caret moves only for a person who has not asked for less motion.
    expect(thinking.innerHTML).toContain('motion-safe:animate-pulse');
    expect(field().value).toBe('');
    expect(screen.getByText(copy.composer.sendBusy)).toBeTruthy();
    expect(screen.queryByRole('group', { name: copy.starters.label })).toBeNull();
    type('And a fee.');
    expect(sendButton().disabled).toBe(true);

    // The reply is landed by asking: the settle carries the turn's job.
    await tick();
    expect(posts('/api/apps/change/settle')).toHaveLength(1);
    expect(posts('/api/apps/change/settle')[0]!.body).toEqual({
      projectId: 'proj 1',
      jobId: 'job-1',
    });
    await calls[2]!.answer({ outcome: 'pending', ...thread([sent]) });
    expect(screen.getByRole('status').textContent).toContain(copy.thinking);
    await tick();
    const asked = question();
    await calls[3]!.answer({ outcome: 'landed', ...thread([sent, asked]) });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('Before I write anything, 2 questions.')).toBeTruthy();
    expect(screen.getByText('Who sets it?')).toBeTruthy();
    expect(screen.getByText(copy.question.waiting)).toBeTruthy();
    expect(sendButton().disabled).toBe(false);
    // The reply landed, so the poll stopped.
    await tick(POLL_MS * 3);
    expect(calls).toHaveLength(4);

    const answers = within(screen.getByRole('group', { name: copy.question.suggestedAnswer }));
    await press(answers.getByRole('button', { name: 'A due date' }));
    expect(posts('/api/apps/change')).toHaveLength(2);
    expect(posts('/api/apps/change')[1]!.body).toEqual({ projectId: 'proj 1', text: 'A due date' });
    // The draft the person was writing is theirs to keep.
    expect(field().value).toBe('And a fee.');
    const answered = person('A due date', { jobId: 'job-2' });
    await calls[4]!.answer({ jobId: 'job-2', turn: answered });
    await tick();
    expect(posts('/api/apps/change/settle')[2]!.body).toEqual({
      projectId: 'proj 1',
      jobId: 'job-2',
    });
    const stated = summary();
    await calls[5]!.answer({
      outcome: 'landed',
      ...thread([sent, asked, answered, stated], { confirmableSummaryTurnId: stated.id }),
    });
    expect(screen.getByText(copy.summary.lead)).toBeTruthy();
    expect(screen.getByText(copy.summary.confirmHelper)).toBeTruthy();
    // The composer stays open beside the summary.
    expect(sendButton().disabled).toBe(false);

    const confirm = screen.getByRole('button', { name: copy.summary.confirm }) as HTMLButtonElement;
    await press(confirm);
    await press(confirm);
    expect(posts('/api/apps/change/confirm')).toHaveLength(1);
    expect(posts('/api/apps/change/confirm')[0]!.body).toEqual({
      projectId: 'proj 1',
      summaryTurnId: stated.id,
    });
    expect(confirm.disabled).toBe(true);
    await calls[6]!.answer({ changeId: 'change-1', jobId: 'change-job-1' });
    // Confirmed: the control is gone and the thread is read again.
    expect(screen.queryByRole('button', { name: copy.summary.confirm })).toBeNull();
    expect(calls[7]!.method).toBe('GET');
    expect(screen.getByText('Add a due date to every invoice.')).toBeTruthy();
  });

  it('keeps the newer thread when an abandoned read answers late', async () => {
    abortRejects = false;
    const sent = person('Add a due date.');
    await open(thread([sent]));
    await tick();
    expect(calls).toHaveLength(2);
    // Still out after the stall wait: abandoned, and the next read goes.
    await tick(STALL_MS);
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(calls).toHaveLength(3);
    const stated = summary();
    await calls[2]!.answer({ outcome: 'landed', ...thread([sent, stated]) });
    await calls[1]!.answer({ outcome: 'pending', ...thread([sent]) });
    expect(screen.getByText(stated.text)).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('holds one read in flight, and keeps the thread through a tick that fails', async () => {
    const sent = person('Add a due date.');
    await open(thread([sent]));
    await tick();
    await tick();
    expect(calls).toHaveLength(2);
    await calls[1]!.refuse(502);
    expect(screen.getByText('Add a due date.')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain(copy.thinking);
    expect(screen.queryByRole('alert')).toBeNull();
    await tick();
    expect(calls).toHaveLength(3);
  });

  it('says a reply did not come, and asks for it again on Retry', async () => {
    const sent = person('Add a due date.');
    await open(thread([sent]));
    await tick();
    await calls[1]!.answer({ outcome: 'failed', ...thread([sent]) });
    expect(screen.queryByRole('status')).toBeNull();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(copy.actionFailed);
    await tick(POLL_MS * 3);
    expect(calls).toHaveLength(2);

    await press(within(alert).getByRole('button', { name: copy.retry }));
    expect(calls[2]!.body).toEqual({ projectId: 'proj 1', turnId: sent.id });
    await calls[2]!.answer({ jobId: 'job-9', turn: { ...sent, jobId: 'job-9' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain(copy.thinking);
    await tick();
    expect(calls[3]!.body).toEqual({ projectId: 'proj 1', jobId: 'job-9' });
  });

  it('gives up on a turn that never got its job, once the stall wait has passed', async () => {
    const cut = person('Add a due date.', { jobId: null });
    await open(thread([cut]));
    await tick();
    // No job to settle, so the plain read is what is asked.
    expect(calls[1]!.method).toBe('GET');
    await calls[1]!.answer(thread([cut]));
    await tick(STALL_MS);
    expect(screen.getByRole('alert').textContent).toContain(copy.actionFailed);
  });

  it('offers the same send again when it did not go through, with the draft kept', async () => {
    await open(thread([]));
    type('Add a due date.');
    await press(sendButton());
    await calls[1]!.drop();
    expect(field().value).toBe('Add a due date.');
    await press(within(screen.getByRole('alert')).getByRole('button', { name: copy.retry }));
    expect(posts('/api/apps/change')[1]!.body).toEqual({
      projectId: 'proj 1',
      text: 'Add a due date.',
    });
  });
});

describe('the keyboard and the rest of the hook', () => {
  it('sends on Enter, breaks the line on Shift+Enter, and leaves an IME candidate alone', async () => {
    await open(thread([]));
    // Enter with nothing typed sends nothing.
    fireEvent.keyDown(field(), { key: 'Enter' });
    type('Add a due date.');
    fireEvent.keyDown(field(), { key: 'a' });
    fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
    fireEvent.compositionStart(field());
    fireEvent.keyDown(field(), { key: 'Enter' });
    fireEvent.compositionEnd(field());
    fireEvent.keyDown(field(), { key: 'Enter', keyCode: 229 });
    expect(calls).toHaveLength(1);
    await act(async () => void fireEvent.keyDown(field(), { key: 'Enter' }));
    expect(posts('/api/apps/change')).toHaveLength(1);
  });

  it('keeps a draft the person typed on while the send was out', async () => {
    await open(thread([]));
    type('Add a due date.');
    await press(sendButton());
    type('Add a due date. And a fee.');
    await calls[1]!.answer({ jobId: 'job-1', turn: person('Add a due date.') });
    expect(field().value).toBe('Add a due date. And a fee.');
  });

  it('draws a question that carries no list as what Motir wrote', async () => {
    await open(
      thread([person('Add a date.'), turn({ kind: 'clarifying_question', text: 'Which date?' })]),
    );
    expect(screen.getByText('Which date?')).toBeTruthy();
    expect(screen.getByText(copy.question.waiting)).toBeTruthy();
  });

  it('offers the same confirm again when it did not go through', async () => {
    const stated = summary();
    await open(
      thread([person('Add a due date.'), stated], { confirmableSummaryTurnId: stated.id }),
    );
    await press(screen.getByRole('button', { name: copy.summary.confirm }));
    await calls[1]!.refuse(500);
    await press(within(screen.getByRole('alert')).getByRole('button', { name: copy.retry }));
    expect(posts('/api/apps/change/confirm')).toHaveLength(2);
    expect(posts('/api/apps/change/confirm')[1]!.body).toEqual(
      posts('/api/apps/change/confirm')[0]!.body,
    );
    await calls[2]!.answer({ changeId: 'change-1', jobId: 'change-job-1' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says a confirm met a running change even when the answer names none', async () => {
    const stated = summary();
    await open(
      thread([person('Add a due date.'), stated], { confirmableSummaryTurnId: stated.id }),
    );
    await press(screen.getByRole('button', { name: copy.summary.confirm }));
    await calls[1]!.refuse(409, { code: 'change_already_running' });
    expect(screen.getByRole('alert').textContent).toContain(copy.refusal.runningHeading);
  });

  it('turns read-only when a settle answers the permission refusal', async () => {
    const sent = person('Add a due date.');
    await open(thread([sent]));
    await tick();
    await calls[1]!.refuse(403, { code: 'FORBIDDEN', permission: 'app:deploy' });
    expect(screen.getByTestId('change-read-only')).toBeTruthy();
    // From here the plain read is what is asked.
    await tick();
    expect(calls[2]!.method).toBe('GET');
  });

  it('says a re-run that did not go through, and offers it again', async () => {
    const sent = person('Add a due date.');
    await open(thread([sent]));
    await tick();
    await calls[1]!.answer({ outcome: 'unknown_job', ...thread([sent]) });
    await press(within(screen.getByRole('alert')).getByRole('button', { name: copy.retry }));
    await calls[2]!.drop();
    await press(within(screen.getByRole('alert')).getByRole('button', { name: copy.retry }));
    expect(calls[3]!.body).toEqual({ projectId: 'proj 1', turnId: sent.id });
  });

  it('stops everything when the page goes', async () => {
    const sent = person('Add a due date.');
    const utils = await open(thread([sent]));
    await tick();
    utils.unmount();
    expect(calls[1]!.signal.aborted).toBe(true);
    await tick(POLL_MS * 3);
    expect(calls).toHaveLength(2);
  });
});

describe('a refusal', () => {
  it.each([
    ['no_credit', copy.refusal.noCreditBody],
    ['budget_exhausted', copy.refusal.budgetBody],
  ])('says a send refused for %s, with the draft and the thread kept', async (code, line) => {
    const asked = question();
    await open(thread([person('Add a due date.'), asked]));
    type('A due date, please.');
    await press(sendButton());
    await calls[1]!.refuse(402, { code });
    expect(screen.getByRole('alert').textContent).toBe(line);
    expect(field().value).toBe('A due date, please.');
    expect(screen.getByText('Add a due date.')).toBeTruthy();
    expect(sendButton().disabled).toBe(false);
    // Nothing is retried for the person: the line says why.
    expect(within(screen.getByRole('alert')).queryByRole('button')).toBeNull();
  });

  it('says a confirm refused for no credit', async () => {
    const stated = summary();
    await open(
      thread([person('Add a due date.'), stated], { confirmableSummaryTurnId: stated.id }),
    );
    await press(screen.getByRole('button', { name: copy.summary.confirm }));
    await calls[1]!.refuse(402, { code: 'no_credit' });
    expect(screen.getByRole('alert').textContent).toBe(copy.refusal.noCreditBody);
    expect(screen.getByRole('button', { name: copy.summary.confirm })).toBeTruthy();
  });

  it('says a change is already running, and leaves the thread and the composer', async () => {
    const asked = question();
    await open(thread([person('Add a due date.'), asked]));
    type('Another change.');
    await press(sendButton());
    await calls[1]!.refuse(409, {
      code: 'direct_change_already_running',
      runningChange: { changeId: 'c', jobId: 'j', jobStatus: 'running', changeText: 'x' },
    });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(copy.refusal.runningHeading);
    expect(alert.textContent).toContain(copy.refusal.runningBody);
    expect(field().value).toBe('Another change.');
    expect(screen.getByText('Which date should an invoice carry?')).toBeTruthy();
  });

  it('drops the control and reads again when the summary is no longer the one to confirm', async () => {
    const stated = summary();
    await open(
      thread([person('Add a due date.'), stated], { confirmableSummaryTurnId: stated.id }),
    );
    await press(screen.getByRole('button', { name: copy.summary.confirm }));
    await calls[1]!.refuse(409, { code: 'change_summary_not_current' });
    expect(screen.queryByRole('button', { name: copy.summary.confirm })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls[2]!.method).toBe('GET');
  });

  it('draws the change-scope refusal with its one way on, under the person’s words', async () => {
    await open(
      thread([
        person('Let people pay by card.'),
        turn({
          kind: 'change_scope_refusal',
          text: 'That needs sign-in and billing.',
          outOfScope: ['sign-in', 'billing'],
        }),
      ]),
    );
    expect(screen.getByText('Let people pay by card.')).toBeTruthy();
    expect(screen.getByText(copy.scope.heading)).toBeTruthy();
    expect(
      screen.getByText(copy.scope.body.replace('{parts}', 'sign-in and billing')),
    ).toBeTruthy();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]!.textContent).toBe(copy.scope.wayOn);
    expect(links[0]!.getAttribute('href')).toBe(PROJECT_TYPE_SETTINGS_HREF);
    expect(PROJECT_TYPE_SETTINGS_HREF).toBe('/settings/project/project-type');
  });

  it('says what Motir wrote when a refusal names no part', async () => {
    await open(thread([turn({ kind: 'change_scope_refusal', text: 'That is outside the app.' })]));
    expect(screen.getByText('That is outside the app.')).toBeTruthy();
  });
});

describe('a person who may not ask', () => {
  it('reads the thread with the Read-only notice in the composer’s place', async () => {
    const stated = summary();
    const asked = question();
    await open(
      thread([person('Add a due date.'), asked, person('A due date'), stated], {
        confirmableSummaryTurnId: stated.id,
      }),
      false,
    );
    expect(screen.getByTestId('change-read-only').textContent).toBe(copy.readOnly);
    expect(screen.getByText(stated.text)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers no answers on a waiting question, and stops asking for a reply in time', async () => {
    const sent = person('Add a due date.');
    await open(thread([sent], { canSend: false }));
    expect(screen.getByTestId('change-read-only')).toBeTruthy();
    // A reader cannot land a reply, so the plain read is what is asked.
    await tick();
    expect(calls[1]!.method).toBe('GET');
    const asked = question();
    await calls[1]!.answer(thread([sent, asked], { canSend: false }));
    expect(screen.getByText('Which date should an invoice carry?')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('stops a reader’s poll once the reply is long overdue, and says nothing', async () => {
    const sent = person('Add a due date.', {
      createdAt: new Date(NOW - READER_WAIT_MS).toISOString(),
    });
    await open(thread([sent], { canSend: false }));
    await tick();
    expect(calls).toHaveLength(1);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    await tick(POLL_MS * 3);
    expect(calls).toHaveLength(1);
  });

  it('puts the notice in the composer’s place when a send answers the permission refusal', async () => {
    const stated = summary();
    await open(
      thread([person('Add a due date.'), stated], { confirmableSummaryTurnId: stated.id }),
    );
    type('And a fee.');
    await press(sendButton());
    await calls[1]!.refuse(403, { code: 'FORBIDDEN', permission: 'app:deploy' });
    expect(screen.getByTestId('change-read-only')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(stated.text)).toBeTruthy();
  });

  it('does the same when a confirm answers the permission refusal', async () => {
    const stated = summary();
    await open(
      thread([person('Add a due date.'), stated], { confirmableSummaryTurnId: stated.id }),
    );
    await press(screen.getByRole('button', { name: copy.summary.confirm }));
    await calls[1]!.refuse(403, { code: 'FORBIDDEN', permission: 'app:deploy' });
    expect(screen.getByTestId('change-read-only')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('an app that has expired', () => {
  const expectClosed = (text: string) => {
    const notice = screen.getByTestId('change-app-expired');
    expect(notice.textContent).toContain(en.expiredApp.heading);
    expect(notice.textContent).toContain(en.settings.appSurface.expired.noWayBack);
    expect(screen.queryByTestId('change-read-only')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    // The thread stays readable.
    expect(screen.getByText(text)).toBeTruthy();
  };

  it.each([
    ['the page’s own render', false, true],
    ['the thread read', true, false],
  ])('keeps the thread and offers nothing, by %s', async (_name, byRead, byPage) => {
    const stated = summary();
    await open(
      thread([person('Add a due date.'), stated], {
        appExpired: byRead,
        confirmableSummaryTurnId: stated.id,
      }),
      true,
      byPage,
    );
    expectClosed(stated.text);
  });

  it.each([
    ['send', 'direct_change_app_expired'],
    ['confirm', 'change_app_expired'],
  ])('closes the conversation when a %s finds it expired', async (action, code) => {
    const stated = summary();
    await open(
      thread([person('Add a due date.'), stated], { confirmableSummaryTurnId: stated.id }),
    );
    if (action === 'send') type('And a fee.');
    await press(
      action === 'send' ? sendButton() : screen.getByRole('button', { name: copy.summary.confirm }),
    );
    await calls[1]!.refuse(409, { code });
    expectClosed(stated.text);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the catalogue and the boundary', () => {
  it('renders in Chinese from the zh catalogue', async () => {
    const stated = summary('为每张发票添加到期日。');
    renderWithIntl(
      <ChangeConversation
        projectId="p"
        canDeploy
        appExpired={false}
        buildRecordId="build-1"
        initialChangeRun={null}
      />,
      { locale: 'zh', messages: zh },
    );
    await calls[0]!.answer(
      thread([person('添加到期日。'), question(), person('到期日'), stated], {
        confirmableSummaryTurnId: stated.id,
      }),
    );
    const z = zh.apps.change;
    expect(screen.getByRole('heading', { name: z.title })).toBeTruthy();
    expect(screen.getByText(z.help)).toBeTruthy();
    expect(screen.getByText(z.opening)).toBeTruthy();
    expect(screen.getByText(z.summary.lead)).toBeTruthy();
    expect(screen.getByRole('button', { name: z.summary.confirm })).toBeTruthy();
    expect(screen.getByRole('button', { name: z.composer.send })).toBeTruthy();
    expect(screen.getByText(z.composer.helper)).toBeTruthy();
    expect(region().textContent).not.toContain(copy.title);
    expect(region().textContent).not.toContain(copy.composer.send);
  });

  it('has no place for a structure panel, a plan-card link or a switch-to-plan control', () => {
    const dir = join(process.cwd(), 'app/(authed)/apps/_components');
    const files = [
      'ChangeConversation.tsx',
      'ChangeThread.tsx',
      'ChangeTurn.tsx',
      'ChangeClarifyingQuestion.tsx',
      'ChangeSummaryTurn.tsx',
      'ChangeScopeRefusalTurn.tsx',
      'ChangeComposer.tsx',
      'ChangeConversationSkeleton.tsx',
      'ChangeConversationReadError.tsx',
      'useChangeConversation.ts',
    ];
    for (const file of files) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect(source, file).not.toMatch(
        /structure|plan[- ]?card|switch[- ]?to[- ]?plan|\/plans?\b/i,
      );
      // Every string comes from the catalogue: no component imports another surface's copy.
      expect(source, file).not.toMatch(/useTranslations\('(?!apps\.change)/);
    }
  });
});
