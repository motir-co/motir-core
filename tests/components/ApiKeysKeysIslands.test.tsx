// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';

/**
 * API keys — the keys section's client islands (MOTIR-12941 · design/api-keys
 * P12–P15): the mint form, the once-only secret and the revoke dialog. The two
 * server actions are mocked; what is proved is what the person SEES and what is
 * NOT called or kept.
 */

const mint = vi.hoisted(() => vi.fn());
const revoke = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
vi.mock('@/app/(authed)/settings/organization/api-keys/keysActions', () => ({
  mintSelfServeKeyAction: mint,
  revokeSelfServeKeyAction: revoke,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, replace: vi.fn() }),
  usePathname: () => '/settings/organization/api-keys',
  useSearchParams: () => new URLSearchParams(''),
}));

const { MintKeyForm } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/keys/MintKeyForm');
const { RevokeKeyDialog } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/keys/RevokeKeyDialog');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the mint form', () => {
  const MODEL_OPTIONS = [
    { id: 'm-a', price: '$1.00 per image' },
    { id: 'm-b', price: 'Free' },
  ];

  function form(props: Partial<React.ComponentProps<typeof MintKeyForm>> = {}) {
    return render(
      <MintKeyForm
        models={MODEL_OPTIONS}
        modelsUnavailable={false}
        nameMaxLength={30}
        canMint
        {...props}
      />,
    );
  }
  const nameInput = () => screen.getByLabelText('Name') as HTMLInputElement;
  const create = () => fireEvent.click(screen.getByRole('button', { name: 'Create key' }));

  it('creates a key from the name alone and shows the secret once', async () => {
    mint.mockResolvedValue({
      ok: true,
      secret: 'sk-live-ABC',
      keyId: 1,
      prefix: 'sk-l',
      name: 'ci',
    });
    form();
    fireEvent.change(nameInput(), { target: { value: '  ci  ' } });
    create();
    expect(await screen.findByTestId('secret-value')).toHaveProperty('textContent', 'sk-live-ABC');
    expect(mint).toHaveBeenCalledWith({
      name: 'ci',
      expiresOn: null,
      quotaUsd: null,
      models: null,
    });
    expect(refresh).toHaveBeenCalled();
    expect(nameInput().value).toBe('');
    expect(screen.getByRole('alert').textContent).toContain('only time the key is shown');
    fireEvent.click(screen.getByRole('button', { name: 'I’ve saved it' }));
    await waitFor(() => expect(screen.queryByTestId('secret-value')).toBeNull());
    expect(document.body.textContent).not.toContain('sk-live-ABC');
  });

  it('sends the optional limits and the chosen models', async () => {
    mint.mockResolvedValue({ ok: true, secret: 's', keyId: 1, prefix: 'p', name: 'n' });
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    fireEvent.change(screen.getByLabelText('Expires (optional)'), {
      target: { value: '2027-03-01' },
    });
    fireEvent.change(screen.getByLabelText('Spending limit (optional)'), {
      target: { value: '25.5' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /m-b/ }));
    create();
    await screen.findByTestId('secret-value');
    expect(mint).toHaveBeenCalledWith({
      name: 'n',
      expiresOn: '2027-03-01',
      quotaUsd: 25.5,
      models: ['m-b'],
    });
  });

  it('blocks an empty or over-long name and a bad limit without calling the action', () => {
    form({ nameMaxLength: 5 });
    create();
    expect(screen.getByText('A name is required, up to 5 characters.')).toBeTruthy();
    fireEvent.change(nameInput(), { target: { value: 'ok' } });
    fireEvent.change(screen.getByLabelText('Spending limit (optional)'), {
      target: { value: '-3' },
    });
    create();
    expect(screen.getByText('Enter an amount above zero, or leave it empty.')).toBeTruthy();
    expect(mint).not.toHaveBeenCalled();
  });

  it('on the cap refusal shows the reason, creates no secret, and keeps what was typed', async () => {
    mint.mockResolvedValue({
      ok: false,
      code: 'cap_reached',
      reason: { code: 'selfserve_key_cap_reached', message: 'cap of 10 reached' },
    });
    form();
    fireEvent.change(nameInput(), { target: { value: 'keep-me' } });
    create();
    const alert = await screen.findByTestId('mint-refusal');
    expect(alert.textContent).toContain('most active keys it can hold');
    expect(screen.getByTestId('mint-refusal-reason').textContent).toBe(
      'selfserve_key_cap_reached: cap of 10 reached',
    );
    expect(screen.queryByTestId('secret-value')).toBeNull();
    expect(nameInput().value).toBe('keep-me');
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden', 'Only organization owners and admins can create keys'],
    ['suspended', 'This organization is suspended'],
    ['not_available', 'aren’t available on this deployment'],
    ['unavailable', 'couldn’t reach the key service'],
    ['failed', 'The key wasn’t created'],
  ])('words the `%s` refusal and creates nothing', async (code, text) => {
    mint.mockResolvedValue({ ok: false, code });
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    expect((await screen.findByTestId('mint-refusal')).textContent).toContain(text);
    expect(screen.queryByTestId('secret-value')).toBeNull();
  });

  it('marks the refused field when the action says which one', async () => {
    mint.mockResolvedValue({ ok: false, code: 'invalid', field: 'expiresAt' });
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    expect(await screen.findByText('Choose a date that hasn’t passed.')).toBeTruthy();
    cleanup();
    mint.mockResolvedValue({ ok: false, code: 'invalid', field: 'request' });
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    expect((await screen.findByTestId('mint-refusal')).textContent).toContain('aren’t accepted');
  });

  it('treats a thrown action as a plain failure', async () => {
    mint.mockRejectedValue(new Error('network'));
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    expect((await screen.findByTestId('mint-refusal')).textContent).toContain('wasn’t created');
  });

  it('disables the form for a viewer without the right', () => {
    form({ canMint: false });
    expect(nameInput().disabled).toBe(true);
    create();
    expect(mint).not.toHaveBeenCalled();
  });

  it('copies the secret, and says so when copying fails', async () => {
    mint.mockResolvedValue({ ok: true, secret: 'sk-copy-me', keyId: 1, prefix: 'p', name: 'n' });
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('no'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    await screen.findByTestId('secret-value');
    fireEvent.click(screen.getByRole('button', { name: 'Copy key' }));
    await waitFor(() =>
      expect(screen.getByTestId('secret-copy-status').textContent).toBe(
        'Key copied to your clipboard.',
      ),
    );
    expect(writeText).toHaveBeenCalledWith('sk-copy-me');
    fireEvent.click(screen.getByRole('button', { name: 'Copied' }));
    await waitFor(() =>
      expect(screen.getByTestId('secret-copy-status').textContent).toContain('couldn’t be copied'),
    );
  });

  it('Escape on the secret dialog drops the secret', async () => {
    mint.mockResolvedValue({ ok: true, secret: 'sk-esc', keyId: 1, prefix: 'p', name: 'n' });
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    await screen.findByTestId('secret-value');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('secret-value')).toBeNull());
    expect(document.body.textContent).not.toContain('sk-esc');
  });

  describe('revoke dialog', () => {
    function dialog(canRevoke = true) {
      return render(<RevokeKeyDialog keyId={7} name="ci-bot" canRevoke={canRevoke} />);
    }
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Revoke ci-bot' }));

    it('cancel calls nothing', () => {
      dialog();
      open();
      expect(screen.getByText('Revoke “ci-bot”?')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(revoke).not.toHaveBeenCalled();
    });

    it('confirm revokes once, by id, and refreshes the list', async () => {
      revoke.mockResolvedValue({ ok: true, revoked: true });
      dialog();
      open();
      fireEvent.click(screen.getByRole('button', { name: 'Revoke key' }));
      await waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith(7);
    });

    it.each([
      ['forbidden', 'Only organization owners and admins can revoke keys'],
      ['suspended', 'This organization is suspended'],
      ['not_found', 'isn’t in your organization’s list'],
      ['not_available', 'aren’t available on this deployment'],
      ['failed', 'The key wasn’t revoked'],
    ])('on `%s` says so, keeps the dialog and changes nothing', async (code, text) => {
      revoke.mockResolvedValue({ ok: false, code });
      dialog();
      open();
      fireEvent.click(screen.getByRole('button', { name: 'Revoke key' }));
      expect((await screen.findByTestId('revoke-failure')).textContent).toContain(text);
      expect(screen.getByText('Revoke “ci-bot”?')).toBeTruthy();
    });

    it('a thrown action is a plain failure', async () => {
      revoke.mockRejectedValue(new Error('network'));
      dialog();
      open();
      fireEvent.click(screen.getByRole('button', { name: 'Revoke key' }));
      expect((await screen.findByTestId('revoke-failure')).textContent).toContain('wasn’t revoked');
    });

    it('a viewer without the right cannot open or confirm it', () => {
      dialog(false);
      expect(
        (screen.getByRole('button', { name: 'Revoke ci-bot' }) as HTMLButtonElement).disabled,
      ).toBe(true);
    });

    it('Escape closes the dialog without calling the action', async () => {
      dialog();
      open();
      fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(revoke).not.toHaveBeenCalled();
    });
  });
});
