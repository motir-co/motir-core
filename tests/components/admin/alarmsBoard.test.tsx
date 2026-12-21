// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../../helpers/renderWithIntl';
import type { PlatformAlarmWireDTO } from '@/lib/dto/platformAlarms';

// The alarms page body (MOTIR-13116): every state the approved design draws.

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/admin/alarms',
}));

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const { AlarmsBoard } = await import('@/app/(admin)/admin/alarms/_components/AlarmsBoard');

const READ_AT = '2026-12-21T12:00:00.000Z';

function alarm(over: Partial<PlatformAlarmWireDTO> & { id: string }): PlatformAlarmWireDTO {
  return {
    source: 'cloudwatch',
    name: 'motir-web-cpu',
    summary: 'Threshold crossed',
    startedAt: '2026-12-21T09:00:00.000Z',
    endedAt: null,
    lastRemindedAt: null,
    ...over,
  };
}
const ended = (id: string, endedAt: string, name = 'motir-worker-memory') =>
  alarm({ id, name, startedAt: '2026-12-20T00:00:00.000Z', endedAt });

const view = (over: Partial<NonNullable<Parameters<typeof AlarmsBoard>[0]['view']>> = {}) => ({
  current: [],
  past: [],
  pastTotal: 0,
  nextCursor: null,
  capacityRaised: [],
  ...over,
});

describe('AlarmsBoard', () => {
  it('shows what is firing in plain words, with its facts', () => {
    render(
      <AlarmsBoard
        view={view({ current: [alarm({ id: 'a1', lastRemindedAt: '2026-12-21T10:00:00.000Z' })] })}
        focusId={null}
        readAt={READ_AT}
      />,
    );
    const firing = screen.getByTestId('alarms-firing');
    expect(within(firing).getByText('Web is running at full CPU')).toBeTruthy();
    expect(within(firing).getByText('motir-web-cpu')).toBeTruthy();
    expect(screen.getByText('1 firing')).toBeTruthy();
    expect(screen.queryByTestId('alarms-all-clear')).toBeNull();
  });

  it('says none is firing, and when the last one ended', () => {
    render(
      <AlarmsBoard
        view={view({ past: [ended('p1', '2026-12-21T08:00:00.000Z')], pastTotal: 1 })}
        focusId={null}
        readAt={READ_AT}
      />,
    );
    expect(screen.getByTestId('alarms-all-clear').textContent).toContain('No alarm is firing');
    expect(screen.getByText('None firing')).toBeTruthy();
    expect(screen.getByTestId('alarms-past')).toBeTruthy();
  });

  it('says no alarm has been recorded at all', () => {
    render(<AlarmsBoard view={view()} focusId={null} readAt={READ_AT} />);
    expect(screen.getByTestId('alarms-none-recorded')).toBeTruthy();
    expect(screen.getByText('None recorded')).toBeTruthy();
    expect(screen.queryByTestId('alarms-all-clear')).toBeNull();
  });

  it('never reads a failed read as an all-clear, and retries by refreshing', () => {
    render(<AlarmsBoard view={null} focusId={null} readAt={READ_AT} />);
    expect(screen.getByRole('alert').textContent).toContain('could not be read');
    expect(screen.getByText('Not read')).toBeTruthy();
    expect(screen.queryByTestId('alarms-all-clear')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('shows an alarm without plain-words text as production sent it', () => {
    render(
      <AlarmsBoard
        view={view({
          current: [alarm({ id: 'u1', name: 'strange-thing', summary: 'Exact reason text' })],
        })}
        focusId={null}
        readAt={READ_AT}
      />,
    );
    const firing = screen.getByTestId('alarms-firing');
    expect(within(firing).getByText('No plain-words text yet')).toBeTruthy();
    expect(within(firing).getAllByText('strange-thing').length).toBeGreaterThan(0);
    expect(within(firing).getByText('Exact reason text')).toBeTruthy();
  });

  it('leads a capacity alarm on to the capacity screen', () => {
    render(
      <AlarmsBoard
        view={view({
          current: [alarm({ id: 'c1', source: 'capacity', name: 'Capacity qwen/qwen-max rpm' })],
          capacityRaised: [
            {
              provider: 'qwen',
              model: 'qwen-max',
              limitUnit: 'rpm',
              observedValue: 90,
              limitValue: 100,
              alertSharePercent: 80,
              raisedAt: '2026-12-21T09:00:00.000Z',
            } as never,
          ],
        })}
        focusId={null}
        readAt={READ_AT}
      />,
    );
    const link = within(screen.getByTestId('alarms-firing')).getByRole('link', {
      name: /Provider capacity/,
    });
    expect(link.getAttribute('href')).toBe('/admin/capacity');
  });

  it('rings the alarm a notification opened', () => {
    render(
      <AlarmsBoard
        view={view({
          current: [alarm({ id: 'a1' }), alarm({ id: 'a2', name: 'motir-relay-cpu' })],
        })}
        focusId="a2"
        readAt={READ_AT}
      />,
    );
    expect(document.getElementById('alarm-a2')?.getAttribute('aria-current')).toBeTruthy();
    expect(document.getElementById('alarm-a1')?.getAttribute('aria-current')).toBeNull();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('pages in older alarms and keeps the rows it has', async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        ({
          ok: true,
          json: async () => ({
            past: [ended('p2', '2026-12-18T08:00:00.000Z', 'motir-relay-steal')],
            pastTotal: 2,
            nextCursor: null,
          }),
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', fetchMock);
    render(
      <AlarmsBoard
        view={view({
          past: [ended('p1', '2026-12-21T08:00:00.000Z')],
          pastTotal: 2,
          nextCursor: '2026-12-21T08:00:00.000Z|p1',
        })}
        focusId={null}
        readAt={READ_AT}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Show 1 older/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      '/api/platform/alarms/past?cursor=2026-12-21T08%3A00%3A00.000Z%7Cp1',
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: /older/ })).toBeNull());
    expect(screen.getByTestId('alarms-past').textContent).toContain('Showing 2 of 2');
  });

  it('keeps the button and says so when a page of older alarms cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, json: async () => ({}) }) as unknown as Response),
    );
    render(
      <AlarmsBoard
        view={view({
          past: [ended('p1', '2026-12-21T08:00:00.000Z')],
          pastTotal: 5,
          nextCursor: 'c',
        })}
        focusId={null}
        readAt={READ_AT}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /older/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /older/ })).toBeTruthy());
  });

  it('words every kind of past alarm — known, capacity, unknown — and its duration', () => {
    const day = (id: string, name: string, source: 'cloudwatch' | 'capacity', ms: number) =>
      alarm({
        id,
        name,
        source,
        startedAt: '2026-12-10T00:00:00.000Z',
        endedAt: new Date(Date.parse('2026-12-10T00:00:00.000Z') + ms).toISOString(),
      });
    render(
      <AlarmsBoard
        view={view({
          past: [
            day('p1', 'motir-web-cpu', 'cloudwatch', 3 * 86_400_000 + 2 * 3_600_000),
            day('p2', 'Capacity qwen/qwen-max tpd', 'capacity', 2 * 3_600_000 + 5 * 60_000),
            day('p3', 'odd-name', 'cloudwatch', 7 * 60_000),
            day('p4', 'motir-worker-steal', 'cloudwatch', 20_000),
          ],
          pastTotal: 4,
        })}
        focusId="p3"
        readAt={READ_AT}
      />,
    );
    const past = screen.getByTestId('alarms-past');
    expect(past.textContent).toContain('Web is running at full CPU');
    expect(past.textContent).toContain('3 days 2 h');
    expect(past.textContent).toContain('2 h 5 min');
    expect(past.textContent).toContain('7 min');
    expect(past.textContent).toContain('under 1 min');
    expect(past.textContent).toContain('No plain-words text yet');
    expect(document.getElementById('alarm-p3')?.getAttribute('aria-current')).toBeTruthy();
  });

  it('shows how long a firing alarm has lasted and when it was last reminded', () => {
    render(
      <AlarmsBoard
        view={view({
          current: [
            alarm({ id: 'a1', lastRemindedAt: '2026-12-21T10:00:00.000Z' }),
            alarm({ id: 'a2', name: 'motir-relay-memory' }),
          ],
        })}
        focusId={null}
        readAt={READ_AT}
      />,
    );
    const firing = screen.getByTestId('alarms-firing');
    expect(firing.textContent).toContain('3 h 0 min');
    expect(firing.textContent).toContain('Not yet reminded');
  });
});
