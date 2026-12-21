// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import { ToastProvider } from '@/components/ui/Toast';
import type { NotificationsPageDTO } from '@/lib/dto/notifications';
import type { PlatformAlarmNotificationWireDTO } from '@/lib/dto/platformAlarms';

// Alarm notifications in the bell's drawer (MOTIR-13116): rows for started,
// still-on and ended; unread; a click opens the alarms page and marks them read.

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
});

import { NotificationDrawer } from '@/app/(authed)/_components/NotificationDrawer';

function row(
  id: string,
  kind: PlatformAlarmNotificationWireDTO['kind'],
  over: Partial<PlatformAlarmNotificationWireDTO> = {},
  name = 'motir-web-cpu',
): PlatformAlarmNotificationWireDTO {
  return {
    id,
    kind,
    notifiedAt: '2026-12-21T10:00:00.000Z',
    readAt: null,
    alarm: {
      id: `alarm-${id}`,
      source: 'cloudwatch',
      name,
      summary: 'reason',
      startedAt: '2026-12-21T08:00:00.000Z',
      endedAt: kind === 'ended' ? '2026-12-21T09:30:00.000Z' : null,
      lastRemindedAt: null,
    },
    ...over,
  };
}

function page(alarms: PlatformAlarmNotificationWireDTO[]): NotificationsPageDTO {
  const unread = alarms.filter((a) => a.readAt === null).length;
  return {
    notifications: [],
    totalCount: 0,
    unreadCount: unread,
    unreadByCategory: { direct: unread, watching: 0 },
    nextCursor: null,
    alarms,
  };
}

function renderDrawer(alarms: PlatformAlarmNotificationWireDTO[], patchOk = true) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      return { ok: patchOk, json: async () => ({}) } as unknown as Response;
    }
    return { ok: true, json: async () => page(alarms) } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  const onCountChange = vi.fn();
  const onNavigate = vi.fn();
  render(
    <ToastProvider>
      <NotificationDrawer
        unreadCount={alarms.length}
        onCountChange={onCountChange}
        onNavigate={onNavigate}
      />
    </ToastProvider>,
  );
  return { fetchMock, onCountChange, onNavigate };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('NotificationDrawer — alarm notifications', () => {
  it('shows started, still-on and ended alarms as unread rows, not as an empty inbox', async () => {
    renderDrawer([
      row('1', 'started'),
      row('2', 'still_on', {}, 'motir-relay-steal'),
      row('3', 'ended', {}, 'motir-worker-memory'),
    ]);
    await waitFor(() =>
      expect(document.querySelectorAll('[data-alarm-notification]').length).toBe(3),
    );
    const kinds = [...document.querySelectorAll('[data-alarm-notification]')].map((el) =>
      el.getAttribute('data-alarm-notification'),
    );
    expect(kinds).toEqual(['started', 'still_on', 'ended']);
    expect(document.body.textContent).toContain('is firing');
    expect(document.body.textContent).toContain('is still firing');
    expect(document.body.textContent).toContain('has ended');
  });

  it('opens the alarms page on that alarm, marks it read and closes the drawer', async () => {
    const { fetchMock, onNavigate, onCountChange } = renderDrawer([row('1', 'started')]);
    await waitFor(() => expect(document.querySelector('[data-alarm-notification]')).toBeTruthy());
    const link = within(
      document.querySelector('[data-alarm-notification]') as HTMLElement,
    ).getByRole('link');
    expect(link.getAttribute('href')).toBe('/admin/alarms?alarm=alarm-1');
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalled();
    expect(onCountChange).toHaveBeenCalledWith(0);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url) === '/api/platform/alarms/notifications' &&
            init?.method === 'PATCH' &&
            String(init.body) === JSON.stringify({ ids: ['1'] }),
        ),
      ).toBe(true),
    );
  });

  it('marks one read from its tick without navigating', async () => {
    const { onNavigate, onCountChange } = renderDrawer([row('1', 'started')]);
    await waitFor(() => expect(document.querySelector('[data-alarm-notification]')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onCountChange).toHaveBeenCalledWith(0);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark as read' })).toBeNull());
  });

  it('puts it back unread, and says so, when marking read fails', async () => {
    const { onCountChange } = renderDrawer([row('1', 'ended')], false);
    await waitFor(() => expect(document.querySelector('[data-alarm-notification]')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
    await waitFor(() => expect(onCountChange).toHaveBeenLastCalledWith(1));
    expect(await screen.findByRole('button', { name: 'Mark as read' })).toBeTruthy();
  });

  it('draws an already-read alarm without a tick', async () => {
    renderDrawer([row('1', 'started', { readAt: '2026-12-21T10:05:00.000Z' })]);
    await waitFor(() => expect(document.querySelector('[data-alarm-notification]')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Mark as read' })).toBeNull();
  });
});
