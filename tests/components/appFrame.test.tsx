// @vitest-environment happy-dom
// MOTIR-13276 — the app frame's states with the reachability probe stubbed at `fetch`: a
// cross-origin frame's own `load` never says whether the app answered, so every case here
// drives the probe and the frame separately.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import { renderToString } from 'react-dom/server';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { APP_FRAME_WAIT_MS, AppFrame } from '@/app/(authed)/apps/[buildId]/_components/AppFrame';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { holdFramePages } from '../helpers/holdFramePages';
import { renderWithIntl } from '../helpers/renderWithIntl';

const ADDRESS = 'expense-approvals.motir.example';
const copy = en.apps.appPage;
const withAddress = (text: string) => text.replace('{address}', ADDRESS);

interface Probe {
  url: string;
  init: RequestInit;
  answer: () => Promise<void>;
  refuse: () => Promise<void>;
}
let probes: Probe[];

beforeEach(() => {
  vi.useFakeTimers();
  holdFramePages();
  probes = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    return new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('gone', 'AbortError')));
      probes.push({
        url,
        init,
        answer: () => act(async () => resolve(new Response())),
        refuse: () => act(async () => reject(new TypeError('Failed to fetch'))),
      });
    });
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const frame = () => screen.getByTitle(ADDRESS) as HTMLIFrameElement;
const opening = () => screen.queryByText(withAddress(copy.opening));
const unreachable = () => screen.queryByText(copy.unreachable);
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('AppFrame', () => {
  it('opens the app at its address, then shows it once the probe and the frame both answered', async () => {
    renderWithIntl(<AppFrame address={ADDRESS} />);
    expect(
      screen.getByRole('region', { name: copy.frameRegionName }).getAttribute('aria-busy'),
    ).toBe('true');
    expect(opening()).not.toBeNull();
    expect(frame().getAttribute('src')).toBe(`https://${ADDRESS}`);
    expect(frame().getAttribute('sandbox')).not.toContain('top-navigation');
    expect(probes[0]).toMatchObject({ url: `https://${ADDRESS}`, init: { mode: 'no-cors' } });

    fireEvent.load(frame());
    expect(opening()).not.toBeNull();
    await probes[0]!.answer();
    expect(opening()).toBeNull();
    expect(frame()).toBeTruthy();

    // Once shown, the wait no longer applies.
    act(() => void vi.advanceTimersByTime(APP_FRAME_WAIT_MS * 2));
    expect(unreachable()).toBeNull();
  });

  it('says the app cannot be reached when the probe is refused, even though the frame loaded', async () => {
    renderWithIntl(<AppFrame address={ADDRESS} />);
    fireEvent.load(frame());
    await probes[0]!.refuse();
    expect(unreachable()).not.toBeNull();
    expect(screen.getByText(withAddress(copy.unreachableBody))).toBeTruthy();
    expect(screen.queryByTitle(ADDRESS)).toBeNull();
  });

  it('says so when the frame errors, and when nothing loads within the wait', async () => {
    renderWithIntl(<AppFrame address={ADDRESS} />);
    act(() => void frame().dispatchEvent(new Event('error')));
    expect(unreachable()).not.toBeNull();

    click(copy.retry);
    await probes[1]!.answer();
    act(() => void vi.advanceTimersByTime(APP_FRAME_WAIT_MS - 1));
    expect(unreachable()).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(unreachable()).not.toBeNull();
  });

  it('Try again probes again and loads the restored app', async () => {
    renderWithIntl(<AppFrame address={ADDRESS} />);
    await probes[0]!.refuse();
    click(copy.retry);
    expect(probes).toHaveLength(2);
    expect(opening()).not.toBeNull();
    await probes[1]!.answer();
    fireEvent.load(frame());
    expect(opening()).toBeNull();
    expect(unreachable()).toBeNull();
  });

  it('Reload requests the app again in a new frame at the same address', async () => {
    renderWithIntl(<AppFrame address={ADDRESS} />);
    const before = frame();
    await probes[0]!.answer();
    fireEvent.load(before);
    click(copy.reload);
    expect(frame()).not.toBe(before);
    expect(frame().getAttribute('src')).toBe(`https://${ADDRESS}`);
    expect(probes).toHaveLength(2);
    expect(opening()).not.toBeNull();
  });

  it('drops a refusal that belongs to an attempt already replaced', async () => {
    renderWithIntl(<AppFrame address={ADDRESS} />);
    click(copy.reload);
    await probes[0]!.refuse();
    expect(unreachable()).toBeNull();
  });

  it('opens the app in a new tab, isolated from this page', () => {
    renderWithIntl(<AppFrame address={ADDRESS} />);
    const link = screen.getByRole('link', { name: copy.openInNewTab });
    expect(link.getAttribute('href')).toBe(`https://${ADDRESS}`);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  it('leaves the frame out of the server HTML, so its load cannot beat hydration', () => {
    const html = renderToString(
      <NextIntlClientProvider locale="en" messages={en}>
        <AppFrame address={ADDRESS} />
      </NextIntlClientProvider>,
    );
    expect(html).not.toContain('<iframe');
    expect(html).toContain(withAddress(copy.opening));
  });

  it('reads in Chinese', async () => {
    renderWithIntl(<AppFrame address={ADDRESS} />, { locale: 'zh', messages: zh });
    expect(screen.getByText(withAddress(zh.apps.appPage.opening))).toBeTruthy();
    await probes[0]!.refuse();
    expect(screen.getByText(withAddress(zh.apps.appPage.unreachableBody))).toBeTruthy();
  });
});
