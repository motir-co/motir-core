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
  const ALPHA = { id: 'alpha', name: 'Alpha' };
  const MODEL_OPTIONS = [
    { id: 'm-a', price: '$1.00 per image', provider: ALPHA },
    { id: 'm-b', price: 'Free', provider: ALPHA },
    { id: 'm-c', price: '$2.00 per image', provider: { id: 'beta', name: 'Beta' } },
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
    // Everything starts selected: clear Beta, then one model of Alpha.
    fireEvent.click(screen.getByRole('checkbox', { name: /^Beta,/ }));
    openProvider('Alpha');
    fireEvent.click(screen.getByRole('checkbox', { name: /^m-a,/ }));
    create();
    await screen.findByTestId('secret-value');
    expect(mint).toHaveBeenCalledWith({
      name: 'n',
      expiresOn: '2027-03-01',
      quotaUsd: 25.5,
      models: ['m-b'],
    });
  });

  const openProvider = (name: string) =>
    fireEvent.click(screen.getByRole('button', { name: `${name} models` }));
  const providerBox = (name: string) =>
    screen.getByRole('checkbox', { name: new RegExp(`^${name},`) });

  it('starts with every provider and every model selected, and every provider collapsed', () => {
    form();
    expect(providerBox('Alpha').getAttribute('aria-checked')).toBe('true');
    expect(providerBox('Beta').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('mint-provider-count-alpha').textContent).toBe('All 2 selected');
    expect(screen.getByTestId('mint-provider-count-beta').textContent).toBe('Selected');
    // collapsed: no model box is in the page, and the buttons say so
    expect(screen.queryByRole('checkbox', { name: /^m-a,/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Alpha models' }).getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(screen.getByTestId('mint-models-summary').textContent).toBe(
      'All 3 models selected. This key can use every model, including models added later.',
    );
  });

  it('opens and closes a provider without changing what is selected', () => {
    form();
    openProvider('Alpha');
    const toggle = screen.getByRole('button', { name: 'Alpha models' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBe(
      screen.getByRole('group', { name: 'Alpha models' }).id,
    );
    expect(screen.getByRole('checkbox', { name: 'm-a, Allowed' })).toBeTruthy();
    expect(screen.getByText('$1.00 per image')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'm-a, Allowed' }));
    openProvider('Alpha');
    expect(screen.queryByRole('checkbox', { name: /^m-a,/ })).toBeNull();
    // the cleared model stays cleared while collapsed
    expect(providerBox('Alpha').getAttribute('aria-checked')).toBe('mixed');
    openProvider('Alpha');
    expect(screen.getByRole('checkbox', { name: 'm-a, Not allowed' })).toBeTruthy();
    expect(document.activeElement).not.toBe(null);
  });

  it('clears a whole provider, then selects it whole again, and a partly selected one is completed', () => {
    form();
    fireEvent.click(providerBox('Alpha'));
    expect(providerBox('Alpha').getAttribute('aria-checked')).toBe('false');
    expect(providerBox('Alpha').getAttribute('aria-label')).toBe('Alpha, no models allowed');
    expect(screen.getByTestId('mint-provider-count-alpha').textContent).toBe('None selected');
    expect(screen.getByTestId('mint-models-summary').textContent).toContain(
      '1 of 3 models selected.',
    );
    fireEvent.click(providerBox('Alpha'));
    expect(providerBox('Alpha').getAttribute('aria-checked')).toBe('true');
    openProvider('Alpha');
    fireEvent.click(screen.getByRole('checkbox', { name: /^m-b,/ }));
    expect(providerBox('Alpha').getAttribute('aria-checked')).toBe('mixed');
    expect(providerBox('Alpha').getAttribute('aria-label')).toBe('Alpha, 1 of 2 models allowed');
    expect(screen.getByTestId('mint-provider-count-alpha').textContent).toBe('1 of 2 selected');
    fireEvent.click(providerBox('Alpha'));
    expect(providerBox('Alpha').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('checkbox', { name: 'm-b, Allowed' })).toBeTruthy();
  });

  it('says what a smaller selection means: only these models, none added later', () => {
    form();
    fireEvent.click(providerBox('Beta'));
    expect(screen.getByTestId('mint-models-summary').textContent).toBe(
      '2 of 3 models selected. This key can use only these models. Models added later are not included, even from a provider you selected in full.',
    );
  });

  it('creates an unrestricted key when everything is selected, and again after a key is made', async () => {
    mint.mockResolvedValue({ ok: true, secret: 's', keyId: 1, prefix: 'p', name: 'n' });
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    fireEvent.click(providerBox('Beta'));
    create();
    await screen.findByTestId('secret-value');
    expect(mint).toHaveBeenLastCalledWith(expect.objectContaining({ models: ['m-a', 'm-b'] }));
    fireEvent.click(screen.getByRole('button', { name: 'I’ve saved it' }));
    // every provider and model is selected again
    expect(providerBox('Beta').getAttribute('aria-checked')).toBe('true');
    expect(providerBox('Alpha').getAttribute('aria-checked')).toBe('true');
    fireEvent.change(nameInput(), { target: { value: 'again' } });
    create();
    await waitFor(() => expect(mint).toHaveBeenCalledTimes(2));
    expect(mint).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'again', models: null }));
  });

  it('refuses nothing selected, in the form: no key, nothing sent, what was typed kept', () => {
    form();
    fireEvent.change(nameInput(), { target: { value: 'keep-me' } });
    fireEvent.click(providerBox('Alpha'));
    fireEvent.click(providerBox('Beta'));
    create();
    const alert = screen.getByTestId('mint-models-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('Select at least one model.');
    expect(
      screen.getByRole('group', { name: 'Allowed models' }).getAttribute('aria-describedby'),
    ).toBe(alert.id);
    expect(screen.getByTestId('mint-model-groups').className).toContain('border-(--el-danger)');
    expect(screen.queryByTestId('mint-models-summary')).toBeNull();
    expect(mint).not.toHaveBeenCalled();
    expect(nameInput().value).toBe('keep-me');
    expect(screen.getByRole('button', { name: 'Create key' }).hasAttribute('disabled')).toBe(false);
    // selecting any model clears the message
    fireEvent.click(providerBox('Beta'));
    expect(screen.queryByTestId('mint-models-error')).toBeNull();
    expect(screen.getByTestId('mint-models-summary')).toBeTruthy();
  });

  it('offers models with no provider in a group of their own, so they can still be seen and picked', async () => {
    mint.mockResolvedValue({ ok: true, secret: 's', keyId: 1, prefix: 'p', name: 'n' });
    form({
      models: [
        { id: 'old-1', price: 'Free', provider: null },
        { id: 'old-2', price: 'Free', provider: null },
      ],
    });
    expect(providerBox('Other').getAttribute('aria-checked')).toBe('true');
    openProvider('Other');
    fireEvent.click(screen.getByRole('checkbox', { name: /^old-2,/ }));
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    await screen.findByTestId('secret-value');
    expect(mint).toHaveBeenCalledWith(expect.objectContaining({ models: ['old-1'] }));
  });

  it('still creates an unrestricted key when the model list cannot be read', async () => {
    mint.mockResolvedValue({ ok: true, secret: 's', keyId: 1, prefix: 'p', name: 'n' });
    form({ models: [], modelsUnavailable: true });
    expect(screen.getByTestId('mint-models-unavailable').textContent).toContain(
      'including models added later',
    );
    expect(screen.queryByTestId('mint-model-groups')).toBeNull();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    await screen.findByTestId('secret-value');
    expect(mint).toHaveBeenCalledWith(expect.objectContaining({ models: null }));
  });

  it('treats an empty model list as no list, never as "nothing selected"', async () => {
    mint.mockResolvedValue({ ok: true, secret: 's', keyId: 1, prefix: 'p', name: 'n' });
    form({ models: [] });
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    await screen.findByTestId('secret-value');
    expect(mint).toHaveBeenCalledWith(expect.objectContaining({ models: null }));
    expect(screen.queryByTestId('mint-models-error')).toBeNull();
  });

  it('disables the whole section while the key is being created', async () => {
    let finish!: (v: unknown) => void;
    mint.mockReturnValue(new Promise((r) => (finish = r)));
    form();
    fireEvent.change(nameInput(), { target: { value: 'n' } });
    create();
    // the fieldset is disabled, and a browser disables every control inside it
    // (happy-dom does not propagate that, so the attribute is what is asserted)
    expect(screen.getByRole('group', { name: 'Allowed models' }).hasAttribute('disabled')).toBe(
      true,
    );
    expect(screen.getByRole('button', { name: 'Alpha models' })).toBeTruthy();
    finish({ ok: false, code: 'failed' });
    await screen.findByTestId('mint-refusal');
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
