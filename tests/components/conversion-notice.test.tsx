// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';
import zh from '@/messages/zh.json';
import { enMessages, renderWithIntl } from '../helpers/renderWithIntl';

// THE CONVERSION NOTICE (Story MOTIR-13099 · MOTIR-13424) in every state the design
// draws, against a stubbed server action. The write itself is proven on a real
// database by `tests/settings/projectConversion.integration.test.ts`.

const { convert, push, refresh } = vi.hoisted(() => ({
  convert: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('@/app/(authed)/_project-actions', () => ({ convertProjectToRegularAction: convert }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push, refresh }),
}));

import { ConversionNotice } from '@/app/(authed)/settings/project/project-type/_components/ConversionNotice';

const en = enMessages.settings.projectType.conversionNotice;
const onCancel = vi.fn();

function renderNotice(
  options: { canConvert?: boolean; locale?: string; messages?: Record<string, unknown> } = {},
) {
  const { canConvert = true, ...intl } = options;
  return renderWithIntl(
    <ConversionNotice
      projectId="p1"
      canConvert={canConvert}
      onCancel={onCancel}
      onCloseAutoFocus={() => {}}
    />,
    intl,
  );
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const pressEscape = () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
/** The scrim: a press outside the panel, which Radix hears as a pointer-down. */
function pressScrim() {
  const scrim = screen.getByRole('dialog').previousElementSibling as HTMLElement;
  fireEvent.pointerDown(scrim);
  fireEvent.click(scrim);
}
/** Radix arms its outside-press listener a tick after the dialog mounts. */
const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

beforeEach(() => {
  for (const fn of [convert, push, refresh, onCancel]) fn.mockReset();
  convert.mockResolvedValue({ status: 'converted' });
});
afterEach(cleanup);

describe.each([
  ['en', enMessages],
  ['zh', zh],
] as const)('the Conversion notice in %s', (locale, messages) => {
  const copy = messages.settings.projectType.conversionNotice;

  it('resolves every string of every state from the catalogue', async () => {
    let fail: (reason: Error) => void = () => {};
    convert.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    renderNotice({ locale, messages });

    expect(screen.getByRole('dialog', { name: copy.title })).toBeTruthy();
    expect(screen.getByText(copy.lede)).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      copy.consequence1,
      copy.consequence2,
      copy.consequence3,
      copy.consequence4,
      copy.consequence5,
    ]);
    expect(button(copy.cancel).disabled).toBe(false);

    fireEvent.click(button(copy.confirm));
    expect(button(copy.pending)).toBeTruthy();

    await act(async () => fail(new Error('lost')));
    expect((await screen.findByRole('alert')).textContent).toBe(copy.error);

    fireEvent.click(button(copy.retry));
    expect(await screen.findByText(copy.done)).toBeTruthy();
    expect(button(copy.goToSettings)).toBeTruthy();
    expect(screen.getByRole('dialog', { name: copy.title })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/prototype|原型/i);
  });
});

describe('the Conversion notice', () => {
  it('writes nothing while it is open, and traps focus', async () => {
    renderNotice();
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Forward from the last control wraps to the first, and back again.
    button('Close').focus();
    fireEvent.keyDown(button('Close'), { key: 'Tab' });
    expect(document.activeElement).toBe(button(en.cancel));
    fireEvent.keyDown(button(en.cancel), { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(button('Close'));
    expect(convert).not.toHaveBeenCalled();
  });

  it.each([
    ['Cancel', () => fireEvent.click(button(en.cancel))],
    ['Escape', () => pressEscape()],
    ['the scrim', pressScrim],
    ['the close button', () => fireEvent.click(button('Close'))],
  ])('is cancelled by %s, with no write and no navigation', async (_, dismiss) => {
    renderNotice();
    await settled();
    dismiss();
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(convert).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it('cannot be dismissed while the change is being saved', async () => {
    convert.mockReturnValue(new Promise(() => {}));
    renderNotice();
    fireEvent.click(button(en.confirm));

    const pending = button(en.pending);
    expect(pending.disabled).toBe(true);
    expect(pending.getAttribute('aria-busy')).toBe('true');
    expect(button(en.cancel).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    await settled();
    pressEscape();
    pressScrim();
    expect(onCancel).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(button(en.pending)).toBeTruthy();
  });

  it('sends one request for two presses in the same frame', async () => {
    renderNotice();
    const confirm = button(en.confirm);
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    await screen.findByText(en.done);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(convert).toHaveBeenCalledWith('p1');
  });

  it.each(['converted', 'already_regular'])('reads a %s answer as done', async (status) => {
    convert.mockResolvedValue({ status });
    renderNotice();
    fireEvent.click(button(en.confirm));
    await screen.findByText(en.done);
    // The done state replaces the body and refreshes nothing by itself.
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText(en.lede)).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    ['its control', () => fireEvent.click(button(en.goToSettings))],
    ['Escape', () => pressEscape()],
    ['the scrim', pressScrim],
    ['the close button', () => fireEvent.click(button('Close'))],
  ])('leaves the done state by %s for the regular settings', async (_, leave) => {
    renderNotice();
    fireEvent.click(button(en.confirm));
    await screen.findByText(en.done);
    await settled();
    leave();
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push).toHaveBeenCalledWith(PROJECT_SETTINGS_ROOT);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(push.mock.invocationCallOrder[0]!).toBeLessThan(refresh.mock.invocationCallOrder[0]!);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('keeps the list beside the error and can be cancelled from it', async () => {
    convert.mockRejectedValue(new Error('lost'));
    renderNotice();
    fireEvent.click(button(en.confirm));
    await screen.findByRole('alert');
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(5);
    expect(screen.queryByRole('button', { name: en.confirm })).toBeNull();
    fireEvent.click(button(en.cancel));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it('refuses to confirm for a person who may not convert', async () => {
    renderNotice({ canConvert: false });
    fireEvent.click(button(en.confirm));
    expect(convert).not.toHaveBeenCalled();
    expect(button(en.confirm)).toBeTruthy();
  });
});
