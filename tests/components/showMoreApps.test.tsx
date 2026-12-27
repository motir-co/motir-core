// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ShowMoreApps } from '@/app/(authed)/settings/project/apps/_components/ShowMoreApps';
import type { AppsRoomPageDto, AppsRoomRowDto } from '@/lib/dto/appsRoom';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { renderWithIntl } from '../helpers/renderWithIntl';

// MOTIR-13362 — the Show more apps island: the next page appended under the rows
// already drawn, the control gone on the last page, one request per press, and a
// failed page that keeps the rows and the control. `fetch` is the only stub.

const navigation = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => navigation }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const app = (n: number): AppsRoomRowDto => ({
  id: `build_${n}`,
  name: `App ${n}`,
  href: builtAppPageHref(`build_${n}`),
});
const page = (ns: number[], nextCursor: string | null = null): AppsRoomPageDto => ({
  apps: ns.map(app),
  nextCursor,
});
const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const names = () =>
  within(screen.getByTestId('apps-list'))
    .getAllByRole('listitem')
    .map((row) => row.querySelector('span')!.textContent);
const control = () => screen.queryByRole('button', { name: 'Show more apps' });
const mount = (initialPage: AppsRoomPageDto, projectKey = 'PROD') =>
  renderWithIntl(<ShowMoreApps projectKey={projectKey} initialPage={initialPage} />);

describe('ShowMoreApps', () => {
  it('draws the first page through the room’s list, with one secondary small control under it', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mount(page([1, 2], 'c1'));

    const list = screen.getByRole('list', { name: 'Apps' });
    expect(names()).toEqual(['App 1', 'App 2']);
    // The row is the room's: its name as text, and one link that carries the app's name.
    const rows = within(list).getAllByTestId('apps-row');
    const links = within(rows[0]!).getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe(builtAppPageHref('build_1'));
    expect(links[0]!.getAttribute('aria-label')).toBe('Open app for App 1');
    expect(links[0]!.textContent).toBe('Open app');
    expect(within(rows[0]!).queryAllByRole('button')).toEqual([]);

    expect(screen.getAllByRole('button')).toHaveLength(1);
    const button = control()!;
    expect(button.getAttribute('data-variant')).toBe('secondary');
    expect(button.className).toContain('h-(--height-btn-sm)');
    expect(button.className).toContain('focus-visible:ring-2');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders no control from the start when the first page is the only one', () => {
    mount(page([1, 2]));
    expect(names()).toEqual(['App 1', 'App 2']);
    expect(control()).toBeNull();
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('appends the next page in the order it is answered, advances the cursor, and drops the control on the last page', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer(page([3, 4], 'c 2/+')))
      .mockResolvedValueOnce(answer(page([5])));
    vi.stubGlobal('fetch', fetchMock);
    mount(page([1, 2], 'c1'), 'MY KEY');

    fireEvent.click(control()!);
    await waitFor(() => expect(names()).toEqual(['App 1', 'App 2', 'App 3', 'App 4']));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/projects/MY%20KEY/apps?cursor=c1', {
      headers: { accept: 'application/json' },
    });
    // Another page exists, so the control stays.
    expect(control()).not.toBeNull();

    fireEvent.click(control()!);
    await waitFor(() => expect(names()).toEqual(['App 1', 'App 2', 'App 3', 'App 4', 'App 5']));
    // The second request carries the cursor the first answer named, encoded.
    expect(fetchMock).toHaveBeenLastCalledWith(
      `/api/projects/MY%20KEY/apps?cursor=${encodeURIComponent('c 2/+')}`,
      { headers: { accept: 'application/json' } },
    );
    // The last page: absent, not disabled.
    await waitFor(() => expect(control()).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A read only: no body, no write verb, no other address.
    for (const [url, init] of fetchMock.mock.calls as [string, RequestInit][]) {
      expect(url.startsWith('/api/projects/MY%20KEY/apps?cursor=')).toBe(true);
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
    }
    // Appended in place: nothing navigated or refreshed.
    expect(navigation.refresh).not.toHaveBeenCalled();
    expect(navigation.push).not.toHaveBeenCalled();
    expect(navigation.replace).not.toHaveBeenCalled();
  });

  it('adds no second row for an id it already holds, or one the page itself repeats', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(answer(page([2, 3, 3, 4]))));
    mount(page([1, 2], 'c1'));
    fireEvent.click(control()!);
    await waitFor(() => expect(names()).toEqual(['App 1', 'App 2', 'App 3', 'App 4']));
  });

  it('shows the button’s loading state while a page is in flight, and a second press sends nothing', async () => {
    let land!: (res: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => (land = resolve)));
    vi.stubGlobal('fetch', fetchMock);
    mount(page([1], 'c1'));

    const button = control()!;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    land(answer(page([2], 'c2')));
    await waitFor(() => expect(names()).toEqual(['App 1', 'App 2']));
    await waitFor(() => expect((control() as HTMLButtonElement).disabled).toBe(false));
    expect(control()!.getAttribute('aria-busy')).not.toBe('true');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a non-2xx answer', () => Promise.resolve(answer({ code: 'UNAUTHENTICATED' }, 401))],
    ['a rejected fetch', () => Promise.reject(new TypeError('network'))],
    ['a body that is not JSON', () => Promise.resolve(new Response('<html>', { status: 200 }))],
    ['a body that is not a page', () => Promise.resolve(answer({ apps: 'none' }))],
    ['a page with no cursor field', () => Promise.resolve(answer({ apps: [] }))],
    ['a null body', () => Promise.resolve(answer(null))],
  ])(
    'on %s keeps the rows and the control, says so, and a retry appends and clears the line',
    async (_label, fail) => {
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(fail)
        .mockResolvedValueOnce(answer(page([3])));
      vi.stubGlobal('fetch', fetchMock);
      mount(page([1, 2], 'c1'));

      fireEvent.click(control()!);
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe('Nothing was changed. Try again in a moment.');
      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(names()).toEqual(['App 1', 'App 2']);
      expect(screen.queryByText('No apps yet')).toBeNull();
      await waitFor(() => expect((control() as HTMLButtonElement).disabled).toBe(false));

      // The retry asks for the same cursor.
      fireEvent.click(control()!);
      await waitFor(() => expect(names()).toEqual(['App 1', 'App 2', 'App 3']));
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        '/api/projects/PROD/apps?cursor=c1',
        '/api/projects/PROD/apps?cursor=c1',
      ]);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(control()).toBeNull();
      expect(navigation.refresh).not.toHaveBeenCalled();
    },
  );
});
