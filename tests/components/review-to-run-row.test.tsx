// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { HostedModelsProvider } from '@/components/hosted/HostedModelsProvider';
import { ReviewToRunRow } from '@/components/approvals/ReviewToRunRow';
import type { ReviewRunFactsDTO, ReviewToRunRowDTO } from '@/lib/dto/reviewState';

// THE REVIEW-TO-RUN ROW'S HOSTED DOOR (MOTIR-12032; `design/workbench/design-notes.md`
// § 45.2–§ 45.3, `approvals-row--review-to-run-as-fix.mock.html` R1–R3). Line 2's right group
// offers *Review with Motir agent* — the review doors' door 1 — to a reader who may run the
// card hosted, beside the `motir review` chip, with the credits note under it and every
// refusal in the full-width slot below. DB-free under happy-dom: the routes are stubbed, so
// what is asserted is the REQUEST a press makes and what each answer draws. The layout and
// the overlay press are held by `tests/components/review-path-frame.test.tsx`.

const shallowPush = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => '/workbench',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/navigation/shallowUrl', () => ({ shallowPush, shallowReplace: vi.fn() }));

const toRun = en.approvalGate.reviewPath.toRun;
const doors = en.approvalGate.agentReview.doors;
const refused = en.runs.hosted.refused;

type Answer = { status: number; body: unknown };
type Handler = () => Answer | Promise<Answer>;
let routes: Record<string, Handler> = {};
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const handler = routes[`${init?.method ?? 'GET'} ${String(input).split('?')[0]}`];
  if (!handler) return new Response('{}', { status: 500 });
  const { status, body } = await handler();
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
});
const callsTo = (key: string) =>
  fetchMock.mock.calls.filter(
    ([input, init]) => `${init?.method ?? 'GET'} ${String(input).split('?')[0]}` === key,
  );

const MODELS = 'GET /api/hosted-runs/models';
const HOSTED = 'POST /api/work-items/ACME-9/review-with-motir-agent';

const ROW: ReviewToRunRowDTO = {
  kind: 'review_to_run',
  gateId: 'g-9',
  workItemId: 'w-9',
  identifier: 'ACME-9',
  title: 'Export button',
  subjectVersion: 'v2',
  raisedAt: '2026-11-05T11:00:00Z',
  command: 'motir review ACME-9',
  canReviewHosted: true,
  reviewing: null,
};

const RUNNING: ReviewRunFactsDTO = {
  dispatchRunId: 'run_r1',
  origin: 'hosted',
  label: 'motir review · 2026-12-29 12:00 UTC',
  startedAt: '2026-12-29T12:00:00Z',
  agentName: null,
  byViewer: true,
};

beforeEach(() => {
  routes = {
    [MODELS]: () => ({
      status: 200,
      body: {
        models: [{ id: 'claude-opus-5-5', provider: 'anthropic' }],
        default: 'claude-opus-5-5',
      },
    }),
    [HOSTED]: () => ({ status: 201, body: { dispatchRunId: 'run_r1', created: true } }),
  };
  fetchMock.mockClear();
  shallowPush.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function mountRow(
  row: Partial<ReviewToRunRowDTO> = {},
  opts: { onChanged?: () => void; provider?: boolean; zh?: boolean } = {},
) {
  const el = (
    <ReviewToRunRow
      row={{ ...ROW, ...row }}
      gridTemplate="1fr auto auto auto"
      onChanged={opts.onChanged}
    />
  );
  render(
    opts.provider === false ? el : <HostedModelsProvider>{el}</HostedModelsProvider>,
    opts.zh ? { locale: 'zh', messages: zh } : {},
  );
  await act(async () => {});
}

const line = () => screen.getByTestId('review-to-run-line-ACME-9');

async function pressHosted() {
  await act(async () => {
    fireEvent.click(screen.getByTestId('review-with-motir-agent'));
  });
}

describe('ReviewToRunRow — Review with Motir agent', () => {
  it('a reader who may run the card hosted gets door 1 before the chip, and the credits note', async () => {
    await mountRow();
    const door = within(line()).getByTestId('review-with-motir-agent');
    expect(door.textContent).toContain(doors.motirAgent);
    const chip = within(line()).getByTestId('review-command-copy-ACME-9');
    expect(
      door.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING,
      'the command keeps the right edge',
    ).toBeTruthy();
    expect(door.closest('.relative.z-10'), 'above the row link').toBeTruthy();
    expect(within(line()).getByTestId('review-to-run-credits-note').textContent).toBe(
      toRun.creditsNote,
    );
    expect(callsTo(MODELS)).toHaveLength(1);
  });

  it('the press starts the review with the picked model and re-reads the list, never opening the row', async () => {
    const onChanged = vi.fn();
    await mountRow({}, { onChanged });
    await pressHosted();
    expect(callsTo(HOSTED)).toHaveLength(1);
    const body = JSON.parse(String(callsTo(HOSTED)[0]![1]!.body)) as Record<string, unknown>;
    expect(body.model).toBe('claude-opus-5-5');
    expect(typeof body.idempotencyKey).toBe('string');
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(shallowPush, 'the door never opens the overlay').not.toHaveBeenCalled();
  });

  it('a reader who may not run the card hosted gets the command only', async () => {
    await mountRow({ canReviewHosted: false });
    expect(screen.queryByTestId('review-with-motir-agent')).toBeNull();
    expect(screen.queryByTestId('review-to-run-credits-note')).toBeNull();
    expect(within(line()).getByTestId('review-command-copy-ACME-9')).toBeTruthy();
  });

  it('with no models provider mounted the door is not drawn', async () => {
    await mountRow({}, { provider: false });
    expect(screen.queryByTestId('review-with-motir-agent')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the hosted kill-switch hides the door and its note, and leaves the command', async () => {
    routes[HOSTED] = () => ({ status: 403, body: { code: 'ORG_FEATURE_DISABLED' } });
    await mountRow();
    await pressHosted();
    expect(screen.queryByTestId('review-with-motir-agent')).toBeNull();
    expect(screen.queryByTestId('review-to-run-credits-note')).toBeNull();
    expect(within(line()).getByTestId('review-command-copy-ACME-9')).toBeTruthy();
  });

  it('a refusal is drawn in the slot under line 2', async () => {
    routes[HOSTED] = () => ({ status: 402, body: { code: 'hosted_run_out_of_credits' } });
    await mountRow();
    await pressHosted();
    expect(within(line()).getByTestId('review-hosted-refused-outOfCredits').textContent).toContain(
      refused.outOfCredits.title,
    );
  });

  it('a stale page re-reads the list', async () => {
    const onChanged = vi.fn();
    routes[HOSTED] = () => ({ status: 409, body: { code: 'REVIEW_START_NOT_OFFERED' } });
    await mountRow({}, { onChanged });
    await pressHosted();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('review-hosted-refused-stale')).toBeTruthy();
  });

  it('an unavailable model list draws its retry in the slot', async () => {
    routes[MODELS] = () => ({ status: 500, body: {} });
    await mountRow();
    expect(screen.getByTestId('review-with-motir-agent').hasAttribute('disabled')).toBe(true);
    expect(within(line()).getByTestId('review-hosted-models-unavailable')).toBeTruthy();
  });

  it('an empty model list says so in the slot', async () => {
    routes[MODELS] = () => ({ status: 200, body: { models: [], default: null } });
    await mountRow();
    expect(within(line()).getByTestId('review-hosted-models-empty')).toBeTruthy();
  });

  it('renders the door and the credits note in zh as the design notes give them', async () => {
    await mountRow({}, { zh: true });
    expect(screen.getByTestId('review-with-motir-agent').textContent).toContain(
      zh.approvalGate.agentReview.doors.motirAgent,
    );
    expect(screen.getByTestId('review-to-run-credits-note').textContent).toBe(
      '用 Motir 智能体审查的费用从你组织的 AI 额度中扣除。motir review 在你自己的智能体中运行。',
    );
  });
});

// THE ROW WHILE ITS REVIEW RUNS (MOTIR-13763; `design/workbench/design-notes.md` § 47,
// `approvals-row--reviewing.mock.html`): it stays, reads *Reviewing*, says where the review
// runs and links the run, and offers nothing that could start a second one.
describe('ReviewToRunRow — while the review runs', () => {
  const at = (iso: string) => vi.spyOn(Date, 'now').mockReturnValue(new Date(iso).getTime());
  afterEach(() => vi.restoreAllMocks());
  const row = () => screen.getByTestId('review-to-run-row-g-9');

  it('wears the Reviewing tag and the sky disc in the place of the waiting ones', async () => {
    await mountRow();
    expect(row().textContent).toContain(toRun.tag);
    expect(row().querySelector('span.rounded-full')!.className).toContain('--el-tint-yellow');
    cleanup();

    await mountRow({ reviewing: RUNNING });
    expect(row().textContent).not.toContain(toRun.tag);
    expect(row().textContent).toContain('Reviewing');
    expect(row().querySelector('svg.animate-spin')?.getAttribute('aria-hidden')).toBe('true');
    const disc = row().querySelector('span.rounded-full')!.className;
    expect(disc).toContain('--el-tint-sky');
    expect(disc).not.toContain('--el-tint-yellow');
  });

  it('draws no control that starts a review, even for a reader who may run one', async () => {
    await mountRow({ reviewing: RUNNING, canReviewHosted: true });
    expect(within(row()).queryAllByRole('button')).toEqual([]);
    expect(screen.queryByTestId('review-with-motir-agent')).toBeNull();
    expect(screen.queryByTestId('review-command-copy-ACME-9')).toBeNull();
    expect(screen.queryByTestId('review-to-run-credits-note')).toBeNull();
    expect(row().textContent).not.toContain('motir review');
  });

  it.each([
    [{ origin: 'hosted', agentName: null }, 'Reviewing in Motir agent.'],
    [{ origin: 'instance', agentName: 'Claude Code' }, 'Reviewing in Claude Code.'],
    [{ origin: 'instance', agentName: null }, 'Reviewing in an agent.'],
    // A review run with the `motir review` skill (MOTIR-13771): the harness it runs in.
    [{ origin: 'local', agentName: 'Codex' }, 'Reviewing in Codex.'],
  ] as const)('says where the review runs: %o', async (run, sentence) => {
    await mountRow({ reviewing: { ...RUNNING, ...run } });
    expect(line().querySelector('b')?.textContent).toBe(sentence);
    expect(line().textContent).toContain(`${sentence} Your approval is asked once it passes.`);
  });

  it.each([
    ['2026-12-29T12:00:30Z', 'Started now · See the run'],
    ['2026-12-29T12:04:00Z', 'Started 4 min. ago · See the run'],
    ['2026-12-29T14:00:00Z', 'Started 2 hr. ago · See the run'],
  ])('says when it started: at %s', async (now, text) => {
    at(now);
    await mountRow({ reviewing: RUNNING });
    expect(line().textContent).toContain(text);
    const time = line().querySelector('time')!;
    expect(time.getAttribute('datetime')).toBe(RUNNING.startedAt);
    expect(time.getAttribute('title')).toBeTruthy();
  });

  it('links the run as its own press target, and pressing the row opens the overlay', async () => {
    await mountRow({ reviewing: RUNNING });
    const run = screen.getByRole('link', { name: 'See the review run of ACME-9' });
    expect(run.getAttribute('href')).toBe('/runs?run=run_r1');
    expect(run.closest('.relative.z-10'), 'above the row link').toBeTruthy();

    const door = screen.getByRole('link', {
      name: 'Open ACME-9: A review of Export button is running',
    });
    expect(fireEvent.click(door), 'the navigation to the item is prevented').toBe(false);
    expect(shallowPush).toHaveBeenCalledTimes(1);
    const query = new URLSearchParams(String(shallowPush.mock.calls[0]![0]).split('?')[1]);
    expect([...query.values()]).toEqual(expect.arrayContaining(['ACME-9', 'agent_review']));
  });

  it('renders in zh as the design notes give it', async () => {
    at('2026-12-29T12:04:00Z');
    await mountRow(
      { reviewing: { ...RUNNING, agentName: 'Claude Code', origin: 'instance' } },
      { zh: true },
    );
    expect(row().textContent).toContain('审查中');
    expect(line().textContent).toContain('正在 Claude Code 中审查。审查通过后才会请求你的审批。');
    expect(line().textContent).toContain('4分钟前开始 · 查看运行');
    expect(screen.getByRole('link', { name: '查看 ACME-9 的审查运行' })).toBeTruthy();
    expect(
      screen.getByRole('link', { name: '打开 ACME-9：对Export button的审查正在进行' }),
    ).toBeTruthy();
  });
});
