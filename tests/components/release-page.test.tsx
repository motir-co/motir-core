// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import type {
  ProjectReleaseDto,
  ReleasePageCardDto,
  ReleasePageDto,
  ReleasePageGroupDto,
} from '@/lib/dto/releases';

// A release's page in the browser (Story MOTIR-7139 · MOTIR-13921), per
// `design/releases/releases--read-and-delete.mock.html` panels 2 to 6.

const mocks = vi.hoisted(() => {
  const refresh = vi.fn();
  return { refresh, read: vi.fn(), router: { refresh } };
});
vi.mock('next/navigation', () => ({
  useRouter: () => mocks.router,
  usePathname: () => '/releases/r1',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/releases/client', () => ({ releasesClient: { read: mocks.read } }));

import { ReleasePageView } from '@/app/(authed)/releases/_components/ReleasePageView';
import { NotYetReleasedLine } from '@/components/releases/NotYetReleasedLine';

const RELEASE: ProjectReleaseDto = {
  id: 'r1',
  version: '2.4.0',
  releaseDate: '2999-03-01',
  description: 'First line\nSecond line',
  stage: 'planned',
  open: true,
};
const LINE = 'In release 2.4.0, not yet released';
const card = (n: number, over: Partial<ReleasePageCardDto> = {}): ReleasePageCardDto => ({
  id: `w${n}`,
  key: `APP-${n}`,
  title: `Title ${n}`,
  kind: 'task',
  points: null,
  ...over,
});
const group = (over: Partial<ReleasePageGroupDto> = {}): ReleasePageGroupDto => ({
  status: 'todo',
  label: 'Next up',
  category: 'todo',
  count: 1,
  continued: false,
  cards: [card(1)],
  ...over,
});
const done = (over: Partial<ReleasePageGroupDto> = {}) =>
  group({ status: 'done', label: 'Done', category: 'done', cards: [card(2)], ...over });
const page = (over: Partial<ReleasePageDto> = {}): ReleasePageDto => ({
  release: RELEASE,
  progress: { cards: 2, doneCards: 1, points: 0, donePoints: 0, cardsWithoutPoints: 2 },
  groups: [group(), done()],
  page: 1,
  pageSize: 50,
  ...over,
});
const ok = (data: ReleasePageDto) => ({ ok: true, data });
const fail = (kind: string) => ({ ok: false, refusal: { kind } });
const show = async (data: ReleasePageDto, startPage = 1) => {
  mocks.read.mockResolvedValueOnce(ok(data));
  renderWithIntl(<ReleasePageView projectKey="APP" releaseId="r1" startPage={startPage} />);
  await screen.findByRole('heading', { level: 1 });
};
const MANY = { cards: 120, doneCards: 20, points: 0, donePoints: 0, cardsWithoutPoints: 120 };
const go = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  mocks.read.mockReset();
  mocks.refresh.mockReset();
  window.history.replaceState(null, '', '/releases/r1');
});
afterEach(cleanup);

describe('the release', () => {
  it('has its way back, its facts and no control that changes anything', async () => {
    await show(page());
    expect(screen.getByRole('link', { name: 'Back to releases' }).getAttribute('href')).toBe(
      '/releases',
    );
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('2.4.0');
    expect(screen.getByText('Planned')).toBeTruthy();
    expect(screen.getByText(/First line/).textContent).toBe('First line\nSecond line');
    expect(screen.queryByRole('button')).toBeNull();
    expect(mocks.read).toHaveBeenCalledWith('APP', 'r1', 1);
  });

  it('says that it is late, or released, or has no description, in words', async () => {
    const LATE = /release date has passed/;
    await show(page({ release: { ...RELEASE, open: false, description: null } }));
    expect(screen.getByText('Date passed')).toBeTruthy();
    expect(screen.getByText(LATE)).toBeTruthy();
    expect(screen.getByText('No description yet.')).toBeTruthy();
    expect(screen.getByText(LINE)).toBeTruthy();
    cleanup();
    await show(page({ release: { ...RELEASE, open: false, stage: 'released' } }));
    expect(screen.getByText('Released')).toBeTruthy();
    expect(screen.queryByText(LATE)).toBeNull();
    expect(screen.queryByText(LINE)).toBeNull();
  });
});

describe('the progress', () => {
  it('is in words, and the bars are named by them', async () => {
    await show(
      page({
        progress: { cards: 9, doneCards: 3, points: 21, donePoints: 5.5, cardsWithoutPoints: 1 },
      }),
    );
    const cards = screen.getByRole('progressbar', { name: 'Items 3 of 9 done' });
    expect(cards.getAttribute('aria-valuenow')).toBe('3');
    expect(cards.getAttribute('aria-valuemax')).toBe('9');
    expect(screen.getByRole('progressbar', { name: 'Points 5.5 of 21 done' })).toBeTruthy();
    expect(screen.getByText('1 item has no points and is not in this number.')).toBeTruthy();
  });

  it('draws no bar for points when no card has any, and no note when all have', async () => {
    await show(page());
    expect(screen.getAllByRole('progressbar')).toHaveLength(1);
    expect(screen.getByText('No item in this release has points.')).toBeTruthy();
    cleanup();
    await show(
      page({
        // Points of nought are points.
        progress: { cards: 2, doneCards: 2, points: 0, donePoints: 0, cardsWithoutPoints: 0 },
      }),
    );
    expect(screen.getAllByRole('progressbar')).toHaveLength(2);
    expect(screen.queryByText(/not in this number/)).toBeNull();
  });
});

describe('the cards', () => {
  it('are links under their status, and only a done one has the line', async () => {
    await show(
      page({
        groups: [
          group({ count: 70, continued: true, cards: [card(1, { points: 3 })] }),
          done({ cards: [card(2, { points: 1 })] }),
        ],
      }),
    );
    const first = screen.getByRole('region', { name: 'Next up 70 Continued from the page before' });
    const link = within(first).getByRole('link');
    expect(link.getAttribute('href')).toBe('/items/APP-1');
    expect(link.textContent).toContain('3 points');
    expect(within(first).queryByText(LINE)).toBeNull();
    const second = screen.getByRole('region', { name: 'Done 1' });
    expect(within(second).getByRole('link').textContent).toMatch(/1 point$/);
    expect(within(second).getByText(LINE)).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('turn page by page: arriving, then there, with the focus on the pager', async () => {
    await show(page({ progress: MANY }));
    let answer!: (value: unknown) => void;
    mocks.read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const last = screen.getByRole('button', { name: 'Page 3' });
    last.focus();
    fireEvent.click(last);
    expect(screen.getByRole('status').textContent).toBe('Reading the items…');
    expect(screen.queryAllByTestId('release-card')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Page 3' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(screen.getByText('20 of 120 done')).toBeTruthy();
    expect(window.location.search).toBe('?page=3');
    await act(async () => answer(ok(page({ progress: MANY, page: 3, groups: [done()] }))));
    expect(screen.getAllByTestId('release-card')).toHaveLength(1);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Page 3');

    // An arrow that goes off on the page it opens hands the focus to that page.
    mocks.read.mockResolvedValue(ok(page({ progress: MANY, page: 2 })));
    go('Previous page');
    await screen.findAllByTestId('release-card');
    mocks.read.mockResolvedValue(ok(page({ progress: MANY, page: 1 })));
    const previous = screen.getByRole('button', { name: 'Previous page' });
    previous.focus();
    fireEvent.click(previous);
    await screen.findAllByTestId('release-card');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Page 1');
    expect(window.location.search).toBe('');
  });

  it('keep what is above them when a page fails, and try that page again', async () => {
    await show(page({ progress: MANY }));
    mocks.read.mockResolvedValueOnce(fail('failed'));
    go('Page 2');
    const alert = await screen.findByText("Couldn't load these items");
    expect(alert).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('2.4.0');
    expect(screen.queryAllByTestId('release-card')).toHaveLength(0);
    mocks.read.mockResolvedValueOnce(ok(page({ progress: MANY, page: 2 })));
    go('Try again');
    await screen.findAllByTestId('release-card');
    expect(mocks.read.mock.calls.map((call) => call[2])).toEqual([1, 2, 2]);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('let the page asked for last win', async () => {
    await show(page({ progress: MANY }));
    let slow!: (value: unknown) => void;
    mocks.read.mockReturnValueOnce(new Promise((resolve) => (slow = resolve)));
    go('Page 2');
    mocks.read.mockResolvedValueOnce(ok(page({ progress: MANY, page: 3, groups: [done()] })));
    go('Page 3');
    await screen.findByRole('region', { name: 'Done 1' });
    await act(async () => slow(ok(page({ progress: MANY, page: 2, groups: [group()] }))));
    expect(screen.queryByRole('region', { name: 'Next up 1' })).toBeNull();
  });
});

describe('the other states', () => {
  it('arrives with a real way back, and starts at the page in the address', async () => {
    mocks.read.mockReturnValue(new Promise(() => {}));
    renderWithIntl(<ReleasePageView projectKey="APP" releaseId="r1" startPage={4} />);
    expect(screen.getByTestId('release-frame')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to releases' })).toBeTruthy();
    expect(mocks.read).toHaveBeenCalledWith('APP', 'r1', 4);
  });

  it('a failed read shows no fact and no number, and is never an empty release', async () => {
    mocks.read.mockResolvedValueOnce(fail('failed'));
    renderWithIntl(<ReleasePageView projectKey="APP" releaseId="r1" startPage={1} />);
    await screen.findByText("Couldn't load this release");
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.queryByText(/No items in this release/)).toBeNull();
    mocks.read.mockResolvedValueOnce(ok(page()));
    go('Try again');
    await waitFor(() => expect(screen.getAllByTestId('release-card')).toHaveLength(2));
  });

  it('a release that went meanwhile is the server’s to answer', async () => {
    mocks.read.mockResolvedValueOnce(fail('refused'));
    renderWithIntl(<ReleasePageView projectKey="APP" releaseId="r1" startPage={1} />);
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
  });

  it('with no cards it keeps its facts, and advises adding only while it is open', async () => {
    const none = {
      progress: { cards: 0, doneCards: 0, points: 0, donePoints: 0, cardsWithoutPoints: 0 },
      groups: [],
    };
    await show(page(none));
    expect(screen.getByText('No items in this release yet')).toBeTruthy();
    expect(screen.getByText(/choose Set release/)).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    for (const stage of ['planned', 'released'] as const) {
      cleanup();
      await show(page({ ...none, release: { ...RELEASE, open: false, stage } }));
      expect(screen.getByText('No items in this release')).toBeTruthy();
      expect(screen.queryByText(/choose Set release/)).toBeNull();
    }
  });
});

describe('NotYetReleasedLine', () => {
  it('is for a done card in a release that is not released, and for nothing else', () => {
    const { container, rerender } = renderWithIntl(
      <NotYetReleasedLine category="done" release={RELEASE} />,
    );
    expect(container.textContent).toBe(LINE);
    for (const line of [
      <NotYetReleasedLine key="1" category="done" release={{ ...RELEASE, stage: 'released' }} />,
      <NotYetReleasedLine key="2" category="done" release={null} />,
      <NotYetReleasedLine key="3" category="in_progress" release={RELEASE} />,
      <NotYetReleasedLine key="4" category="todo" release={RELEASE} />,
    ]) {
      rerender(line);
      expect(container.textContent).toBe('');
    }
  });
});
