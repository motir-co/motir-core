// @vitest-environment happy-dom
// MOTIR-13610 — the Access place over the real en and zh catalogues: the read, the two
// options, the Make-public confirmation, and every state each comes to. The real client
// runs; only `fetch` is a double, so what is asserted is what the route is really asked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { applicationAccessClient } from '@/lib/hosting/applicationAccessClient';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => stubs,
}));

import {
  AccessPlace,
  type AccessPlaceProps,
} from '@/app/(authed)/settings/project/app/[appId]/_components/AccessPlace';

const LOCALES = [
  ['en', en],
  ['zh', zh],
] as const;
type Catalogue = (typeof LOCALES)[number][1];

const ADDRESS = 'crm--acme.motir.site';
const URL_ = '/api/projects/RB%2F1/repositories/row%201/production/access';
const PROPS: AccessPlaceProps = { projectKey: 'RB/1', repositoryId: 'row 1', address: ADDRESS };

const answer = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const access = (value: 'members_only' | 'public' | null, editable = true) =>
  answer({ access: value, editable });

const fetchMock = vi.fn<typeof fetch>();
/** The requests made so far, as `[method, path, body]`. */
const requests = () =>
  fetchMock.mock.calls.map(([url, init]) => [init?.method ?? 'GET', url, init?.body]);
const PUT = (value: string) => ['PUT', URL_, JSON.stringify({ access: value })];
/** An answer held back until the test lets it go. */
function held() {
  let release!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
  return (response: Response) => act(async () => release(response));
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe.each(LOCALES)('in %s', (locale, messages: Catalogue) => {
  const copy = messages.settings.appSurface.access;
  const confirmBody = copy.confirm.body.replace('{address}', ADDRESS);
  const addressLine = copy.setting.address.replace('{address}', ADDRESS);
  const words = { members_only: copy.value.membersOnly, public: copy.value.public };

  const show = (over: Partial<AccessPlaceProps> = {}) =>
    renderWithIntl(<AccessPlace {...PROPS} {...over} />, {
      locale,
      messages,
      onError: (error) => {
        throw error;
      },
    });
  /** The place once its first read has been answered with `first`. */
  async function showRead(first: Response, over: Partial<AccessPlaceProps> = {}) {
    fetchMock.mockResolvedValueOnce(first);
    const view = show(over);
    await waitFor(() => expect(screen.queryByTestId('app-access-loading')).toBeNull());
    return view;
  }
  const radio = (value: 'members_only' | 'public') =>
    screen.getByRole<HTMLInputElement>('radio', { name: words[value] });
  const badge = () => screen.queryByTestId('app-access-badge');
  /** The stored value as the badge and the options say it, together. */
  const expectStored = (value: 'members_only' | 'public') => {
    expect(badge()!.textContent).toBe(words[value]);
    expect(badge()!.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
    expect(radio(value).checked).toBe(true);
    expect(radio(value === 'public' ? 'members_only' : 'public').checked).toBe(false);
  };
  const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
  const openConfirmation = async () => {
    fireEvent.click(radio('public'));
    return screen.findByRole('dialog');
  };

  it('holds the heading, the badge, the two options and the address inside the one region', async () => {
    const { container } = await showRead(access('members_only'));
    const region = screen.getByRole('region', { name: messages.settings.appSurface.accessPlace });
    expect(region.getAttribute('data-testid')).toBe('app-surface-access-place');
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild).toBe(region);

    expect(within(region).getByRole('heading', { level: 2 }).textContent).toBe(copy.heading);
    const group = within(region).getByRole('radiogroup', { name: copy.heading });
    expect(within(group).getAllByRole('radio')).toEqual([radio('members_only'), radio('public')]);
    expect(within(group).getByText(copy.setting.membersOnlyHint)).toBeTruthy();
    expect(within(group).getByText(copy.setting.publicHint)).toBeTruthy();
    expect(within(region).getByText(addressLine)).toBeTruthy();
    expect(requests()).toEqual([['GET', URL_, undefined]]);
  });

  it('while it is read says so twice, as status lines, and shows no value', async () => {
    const release = held();
    show();
    const lines = screen.getAllByRole('status');
    expect(lines.map((l) => l.textContent)).toEqual([copy.badge.loading, copy.setting.loading]);
    expect(lines[0]!.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByTestId('app-access-loading').getAttribute('aria-busy')).toBe('true');
    expect(badge()).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    await release(access('public'));
    expectStored('public');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each(['members_only', 'public'] as const)('reads %s, open to change', async (value) => {
    await showRead(access(value));
    expectStored(value);
    expect(radio('members_only').disabled).toBe(false);
    expect(radio('public').disabled).toBe(false);
    expect(screen.queryByRole('note')).toBeNull();
    // The value is not said by the hue alone: the two differ in glyph and tone as well.
    expect(badge()!.getAttribute('data-access')).toBe(value);
  });

  it.each(['members_only', 'public'] as const)('reads %s, read-only', async (value) => {
    await showRead(access(value, false));
    expectStored(value);
    expect(screen.getByRole('note').textContent).toBe(copy.setting.readOnly);
    for (const option of screen.getAllByRole<HTMLInputElement>('radio')) {
      expect(option.disabled).toBe(true);
      fireEvent.click(option);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests()).toHaveLength(1);
  });

  it('with no application answers no badge, no selection and nothing to choose', async () => {
    await showRead(access(null, false));
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(copy.heading);
    expect(badge()).toBeNull();
    expect(screen.queryByRole('note')).toBeNull();
    for (const option of screen.getAllByRole<HTMLInputElement>('radio')) {
      expect(option.checked).toBe(false);
      expect(option.disabled).toBe(true);
      fireEvent.click(option);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests()).toHaveLength(1);
  });

  it('with no repository row asks nothing at all', async () => {
    show({ repositoryId: null, address: null });
    expect(screen.queryByRole('status')).toBeNull();
    expect(badge()).toBeNull();
    expect(screen.getAllByRole<HTMLInputElement>('radio').every((r) => r.disabled)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('with no address keeps the badge, says no address and offers no change', async () => {
    const { container } = await showRead(access('members_only'), { address: null });
    expectStored('members_only');
    expect(container.textContent).not.toContain(copy.setting.address.split('{address}')[0]!.trim());
    fireEvent.click(radio('public'));
    expect(radio('public').disabled).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests()).toHaveLength(1);
  });

  it.each([
    ['a refusal', () => Promise.resolve(answer({ code: 'X' }, 503))],
    ['a network failure', () => Promise.reject(new TypeError('failed'))],
    ['a body that is no access', () => Promise.resolve(answer({ access: 'team', editable: true }))],
  ])('says it could not be read after %s, and Retry reads again', async (_name, fail) => {
    fetchMock.mockImplementationOnce(fail);
    show();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(copy.setting.readError)).toBeTruthy();
    expect(badge()).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();

    fetchMock.mockResolvedValueOnce(access('public'));
    fireEvent.click(button(copy.setting.retry));
    await waitFor(() => expectStored('public'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(requests()).toEqual([
      ['GET', URL_, undefined],
      ['GET', URL_, undefined],
    ]);
    expect(stubs.refresh).not.toHaveBeenCalled();
    expect(stubs.push).not.toHaveBeenCalled();
  });

  it('asks before making it public: the catalogue’s words, with the focus on Cancel', async () => {
    await showRead(access('members_only'));
    const dialog = await openConfirmation();
    expect(within(dialog).getByText(copy.confirm.title)).toBeTruthy();
    expect(within(dialog).getByText(confirmBody)).toBeTruthy();
    expect(within(dialog).getAllByRole('button')).toEqual([
      button(copy.confirm.cancel),
      button(copy.confirm.makePublic),
    ]);
    await waitFor(() => expect(document.activeElement).toBe(button(copy.confirm.cancel)));
    // Tab from the last control comes back to the first, so the focus cannot leave.
    button(copy.confirm.makePublic).focus();
    fireEvent.keyDown(button(copy.confirm.makePublic), { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(requests()).toHaveLength(1);
  });

  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: copy.confirm.cancel }))],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
  ])('%s closes it, changes nothing, says so and gives the focus back', async (_name, leave) => {
    await showRead(access('members_only'));
    await openConfirmation();
    leave();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expectStored('members_only');
    expect(screen.getByRole('status').textContent).toBe(copy.confirm.cancelled);
    await waitFor(() => expect(document.activeElement).toBe(radio('members_only')));
    expect(requests()).toHaveLength(1);
    // Choosing again puts the line away.
    await openConfirmation();
    expect(screen.queryByText(copy.confirm.cancelled)).toBeNull();
  });

  it('makes it public: the dialog stands, busy, until the route answers', async () => {
    await showRead(access('members_only'));
    await openConfirmation();
    const release = held();
    fireEvent.click(button(copy.confirm.makePublic));
    expect(requests().at(-1)).toEqual(PUT('public'));

    const dialog = screen.getByRole('dialog');
    const [cancel, make] = within(dialog).getAllByRole<HTMLButtonElement>('button');
    expect(make!.textContent).toContain(copy.confirm.makingPublic);
    expect([cancel!.disabled, make!.disabled]).toEqual([true, true]);
    // Nothing closes it now, and the badge still says what is stored.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(badge()!.textContent).toBe(words.members_only);

    await release(access('public'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expectStored('public');
    expect(screen.getByRole('status').textContent).toBe(copy.setting.saved);
    await waitFor(() => expect(document.activeElement).toBe(radio('public')));
    expect(requests()).toHaveLength(2);
  });

  it.each([
    ['a refusal', () => Promise.resolve(answer({ code: 'X' }, 500))],
    ['a network failure', () => Promise.reject(new TypeError('failed'))],
  ])('keeps Members only after %s, and Retry sends it again', async (_name, fail) => {
    await showRead(access('members_only'));
    await openConfirmation();
    fetchMock.mockImplementationOnce(fail);
    fireEvent.click(button(copy.confirm.makePublic));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(alert).getByText(copy.setting.saveFailed)).toBeTruthy();
    expectStored('members_only');

    const release = held();
    fireEvent.click(button(copy.setting.retry));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(copy.setting.saving);
    await release(access('public'));
    expectStored('public');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(requests().slice(1)).toEqual([PUT('public'), PUT('public')]);
    expect(document.activeElement).toBe(radio('public'));
  });

  it('switches back to Members only at once, with no confirmation and no saved line', async () => {
    await showRead(access('public'));
    const release = held();
    fireEvent.click(radio('members_only'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests().at(-1)).toEqual(PUT('members_only'));
    expect(screen.getByRole('status').textContent).toBe(copy.setting.saving);
    expect(screen.getAllByRole<HTMLInputElement>('radio').every((r) => r.disabled)).toBe(true);
    // The badge says what is stored until the answer; the option shows what was chosen.
    expect(badge()!.textContent).toBe(words.public);
    expect(radio('members_only').checked).toBe(true);
    await release(access('members_only'));
    expectStored('members_only');
    expect(screen.queryByText(copy.setting.saved)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a failed switch back returns to Public with Retry, and says nothing untrue', async () => {
    await showRead(access('public'));
    fetchMock.mockResolvedValueOnce(answer({ code: 'X' }, 500));
    fireEvent.click(radio('members_only'));
    await screen.findByRole('alert');
    expectStored('public');
    expect(screen.queryByText(copy.setting.saveFailed)).toBeNull();
    fetchMock.mockResolvedValueOnce(access('members_only'));
    fireEvent.click(button(copy.setting.retry));
    await waitFor(() => expectStored('members_only'));
    expect(requests().slice(1)).toEqual([PUT('members_only'), PUT('members_only')]);
  });
});

describe('a late answer', () => {
  it('to a read that was superseded never lands over the newer one', async () => {
    const releaseFirst = held();
    const view = renderWithIntl(<AccessPlace {...PROPS} />);
    const releaseSecond = held();
    view.rerender(<AccessPlace {...PROPS} repositoryId="row 2" />);
    await releaseSecond(access('public'));
    await releaseFirst(access('members_only'));
    expect(screen.getByTestId('app-access-badge').getAttribute('data-access')).toBe('public');
  });

  it('to a write that was superseded never lands over what was read since', async () => {
    fetchMock.mockResolvedValueOnce(access('public'));
    const view = renderWithIntl(<AccessPlace {...PROPS} />);
    const releaseWrite = held();
    fireEvent.click(await screen.findByRole('radio', { name: 'Members only' }));
    fetchMock.mockResolvedValueOnce(access('public'));
    view.rerender(<AccessPlace {...PROPS} repositoryId="row 2" />);
    await releaseWrite(access('members_only'));
    expect(screen.getByTestId('app-access-badge').getAttribute('data-access')).toBe('public');
  });
});

describe('the client', () => {
  it.each([
    ['no object', 'null'],
    ['no JSON', '<html>'],
    ['no editable', { access: 'public' }],
  ])('answers a failure for a body that is %s', async (_name, body) => {
    fetchMock.mockResolvedValueOnce(answer(body));
    await expect(applicationAccessClient.read('RB', 'r')).resolves.toEqual({ ok: false });
  });

  it('keeps only the access and whether it may be changed', async () => {
    fetchMock.mockResolvedValueOnce(answer({ access: 'public', editable: false, extra: 1 }));
    await expect(applicationAccessClient.write('RB', 'r', 'public')).resolves.toEqual({
      ok: true,
      data: { access: 'public', editable: false },
    });
    expect(fetchMock.mock.calls[0]![1]!.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
    });
  });
});
