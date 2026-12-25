// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import zh from '@/messages/zh.json';
import { enMessages, renderWithIntl } from '../helpers/renderWithIntl';

// THE CONVERSION CARD (Story MOTIR-13099 · MOTIR-13424): what it says, who sees its
// control, and that opening and cancelling the notice writes nothing.

const { convert } = vi.hoisted(() => ({ convert: vi.fn() }));
vi.mock('@/app/(authed)/_project-actions', () => ({ convertProjectToRegularAction: convert }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { ConversionCard } from '@/app/(authed)/settings/project/project-type/_components/ConversionCard';

beforeEach(() => convert.mockReset());
afterEach(cleanup);

describe.each([
  ['en', enMessages],
  ['zh', zh],
] as const)('the Conversion card in %s', (locale, messages) => {
  const copy = messages.settings.projectType.conversionCard;

  it('is a region named by its heading, with the one-way line and the control', () => {
    renderWithIntl(<ConversionCard projectId="p1" canConvert />, { locale, messages });
    const card = within(screen.getByRole('region', { name: copy.heading }));
    expect(card.getByRole('heading', { level: 2, name: copy.heading })).toBeTruthy();
    expect(card.getByText(copy.line)).toBeTruthy();
    expect(card.getByRole('button', { name: copy.control })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/prototype|原型/i);
  });
});

describe('the Conversion card', () => {
  const copy = enMessages.settings.projectType;

  it('says the same without a control when the person may not convert', () => {
    renderWithIntl(<ConversionCard projectId="p1" canConvert={false} />);
    expect(screen.getByText(copy.conversionCard.line)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('opens the notice, and Cancel closes it, writes nothing and returns focus', async () => {
    renderWithIntl(<ConversionCard projectId="p1" canConvert />);
    const control = screen.getByRole('button', { name: copy.conversionCard.control });
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(control);
    const dialog = screen.getByRole('dialog', { name: copy.conversionNotice.title });
    fireEvent.click(within(dialog).getByRole('button', { name: copy.conversionNotice.cancel }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(control));
    expect(convert).not.toHaveBeenCalled();
  });

  it('starts from the default state again after an attempt that failed', async () => {
    convert.mockRejectedValueOnce(new Error('lost'));
    renderWithIntl(<ConversionCard projectId="p1" canConvert />);
    const open = () =>
      fireEvent.click(screen.getByRole('button', { name: copy.conversionCard.control }));

    open();
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: copy.conversionNotice.confirm,
      }),
    );
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: copy.conversionNotice.cancel }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    open();
    const dialog = within(screen.getByRole('dialog'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(dialog.getByRole('button', { name: copy.conversionNotice.confirm })).toBeTruthy();
  });
});
