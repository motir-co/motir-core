// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../../helpers/renderWithIntl';

// The console rail's Alarms row (MOTIR-13116): after Monitoring, for every staff
// role, with a danger count while any alarm is firing and none otherwise.

let pathname = '/admin';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

const { AdminShell } = await import('@/app/(admin)/_components/AdminShell');

const LABELS = new Proxy({} as Record<string, string>, {
  get: (_t, key: string) =>
    key === 'navAlarms' ? 'Alarms' : key === 'navMonitoring' ? 'Monitoring' : key,
}) as never;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderShell(role: 'support' | 'operator' | 'superadmin', alarmsFiring?: number | null) {
  render(
    <AdminShell
      operator={{ email: 'ops@example.com', role }}
      labels={LABELS}
      alarmsFiring={alarmsFiring}
    >
      <p>page</p>
    </AdminShell>,
  );
  return screen.getByRole('navigation');
}

describe('the rail’s Alarms row', () => {
  it.each(['support', 'operator', 'superadmin'] as const)('is there for %s', (role) => {
    const rail = renderShell(role, 0);
    const link = within(rail).getByRole('link', { name: /Alarms/ });
    expect(link.getAttribute('href')).toBe('/admin/alarms');
  });

  it('carries no badge when nothing is firing or the count could not be read', () => {
    for (const n of [0, null] as const) {
      const rail = renderShell('support', n);
      expect(within(rail).getByRole('link', { name: 'Alarms' })).toBeTruthy();
      cleanup();
    }
  });

  it('signals firing alarms with a count a screen reader can read', () => {
    const rail = renderShell('support', 2);
    const link = within(rail).getByRole('link', { name: /Alarms/ });
    expect(link.textContent).toContain('2');
    expect(link.textContent).toContain('2 alarms firing');
  });

  it('marks itself current on its own page', () => {
    pathname = '/admin/alarms';
    const rail = renderShell('support', 0);
    expect(
      within(rail)
        .getByRole('link', { name: /Alarms/ })
        .getAttribute('aria-current'),
    ).toBe('page');
    pathname = '/admin';
  });

  it('asks again for the count when staff move to another page', async () => {
    const fetchMock = vi.fn(
      async () => ({ ok: true, json: async () => ({ firing: 3 }) }) as Response,
    );
    vi.stubGlobal('fetch', fetchMock);
    pathname = '/admin';
    const { rerender } = render(
      <AdminShell operator={{ email: 'a@b.c', role: 'support' }} labels={LABELS} alarmsFiring={0}>
        <p>page</p>
      </AdminShell>,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    pathname = '/admin/jobs';
    rerender(
      <AdminShell operator={{ email: 'a@b.c', role: 'support' }} labels={LABELS} alarmsFiring={0}>
        <p>page</p>
      </AdminShell>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/platform/alarms/firing'));
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /Alarms/ }).textContent).toContain('3 alarms firing'),
    );
    pathname = '/admin';
  });

  it('keeps what it shows when the ask fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    pathname = '/admin';
    const { rerender } = render(
      <AdminShell operator={{ email: 'a@b.c', role: 'support' }} labels={LABELS} alarmsFiring={1}>
        <p>page</p>
      </AdminShell>,
    );
    pathname = '/admin/jobs';
    rerender(
      <AdminShell operator={{ email: 'a@b.c', role: 'support' }} labels={LABELS} alarmsFiring={1}>
        <p>page</p>
      </AdminShell>,
    );
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.getByRole('link', { name: /Alarms/ }).textContent).toContain('1 alarm firing');
    pathname = '/admin';
  });
});
