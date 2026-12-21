// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';

/**
 * API keys — the model API terms elements (MOTIR-12485 · design/api-keys P17): the
 * links row at the foot of the pane and the terms line on the mint form. Both are
 * fed plain strings by the server page; each is present when its URL is and absent
 * when it is not, and minting never depends on either.
 */

const mint = vi.hoisted(() => vi.fn());
vi.mock('@/app/(authed)/settings/organization/api-keys/keysActions', () => ({
  mintSelfServeKeyAction: mint,
  revokeSelfServeKeyAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/settings/organization/api-keys',
  useSearchParams: () => new URLSearchParams(''),
}));

const { ApiLinksRow } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/ApiLinksRow');
const { MintKeyForm } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/keys/MintKeyForm');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const TERMS = 'https://motir.co/legal/api-terms';
const DEV = 'https://motir.co/docs/model-api';

describe('the links row', () => {
  it('links the terms and the developer page, each in a new tab', () => {
    render(<ApiLinksRow termsUrl={TERMS} developerUrl={DEV} />);
    const terms = screen.getByRole('link', { name: 'Model API terms' });
    const dev = screen.getByRole('link', { name: 'Developer page' });
    expect(terms.getAttribute('href')).toBe(TERMS);
    expect(dev.getAttribute('href')).toBe(DEV);
    for (const a of [terms, dev]) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toContain('noopener');
    }
  });

  it('shows only the terms when no docs root is configured', () => {
    render(<ApiLinksRow termsUrl={TERMS} developerUrl={null} />);
    expect(screen.getByRole('link', { name: 'Model API terms' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Developer page' })).toBeNull();
  });

  it('shows only the developer page when no terms are configured', () => {
    render(<ApiLinksRow termsUrl={null} developerUrl={DEV} />);
    expect(screen.queryByRole('link', { name: 'Model API terms' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Developer page' })).toBeTruthy();
  });

  it('renders nothing when neither is configured', () => {
    render(<ApiLinksRow termsUrl={null} developerUrl={null} />);
    expect(screen.queryByTestId('api-links-row')).toBeNull();
  });
});

describe('the mint form terms notice', () => {
  function form(termsUrl?: string | null) {
    return render(
      <MintKeyForm
        models={[]}
        modelsUnavailable
        nameMaxLength={30}
        canMint
        {...(termsUrl === undefined ? {} : { termsUrl })}
      />,
    );
  }

  it('says creating a key accepts the terms, linked, before the Create key button', () => {
    form(TERMS);
    const notice = screen.getByTestId('mint-terms-notice');
    expect(notice.textContent).toBe('By creating a key you agree to the Motir model API terms.');
    const link = notice.querySelector('a')!;
    expect(link.getAttribute('href')).toBe(TERMS);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    const button = screen.getByRole('button', { name: 'Create key' });
    expect(notice.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['null', null],
    ['unset', undefined],
  ])(
    'renders no notice when the terms url is %s, and a key can still be minted',
    async (_label, termsUrl) => {
      mint.mockResolvedValue({ ok: true, secret: 'sk-1', keyId: 1, prefix: 'sk', name: 'ci' });
      form(termsUrl);
      expect(screen.queryByTestId('mint-terms-notice')).toBeNull();
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'ci' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create key' }));
      await waitFor(() => expect(mint).toHaveBeenCalledTimes(1));
    },
  );
});

describe('minting records no acceptance', () => {
  it('the mint action never touches the legal acceptance service or its table', () => {
    const src = readFileSync('app/(authed)/settings/organization/api-keys/keysActions.ts', 'utf8');
    expect(src).not.toMatch(/legalAcceptance|LegalAcceptance|recordAcceptance/);
  });
});
