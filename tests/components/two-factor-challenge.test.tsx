// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import enMessages from '@/messages/en.json';

const verifyTotp = vi.fn();
const verifyOtp = vi.fn();
const verifyBackupCode = vi.fn();
const sendOtp = vi.fn();

vi.mock('@/lib/auth/client', () => ({
  twoFactor: {
    verifyTotp: (...a: unknown[]) => verifyTotp(...a),
    verifyOtp: (...a: unknown[]) => verifyOtp(...a),
    verifyBackupCode: (...a: unknown[]) => verifyBackupCode(...a),
    sendOtp: (...a: unknown[]) => sendOtp(...a),
  },
}));

import { TwoFactorChallenge } from '@/app/(auth)/sign-in/_components/TwoFactorChallenge';

let assignedHref: string | undefined;

beforeEach(() => {
  assignedHref = undefined;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...window.location,
      set href(url: string) {
        assignedHref = url;
      },
      get href() {
        return assignedHref ?? 'http://localhost/sign-in';
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the remembered-device checkbox', () => {
  it('announces checked state instead of role-editor membership state', () => {
    renderWithIntl(
      <TwoFactorChallenge
        email="ada@example.com"
        callbackURL="/items"
        methods={['totp']}
        trustDeviceDays={30}
        otpPeriodMinutes={10}
      />,
    );

    expect(
      screen.getByRole('checkbox', {
        name: 'Don’t ask again on this device for 30 days, Not checked',
      }),
    ).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Held|Not held/ })).toBeNull();
  });
});

const SUSPENDED =
  'This account has been suspended. Contact support if you think this is a mistake.';

const suspendedRefusal = {
  data: null,
  error: { code: 'ACCOUNT_SUSPENDED', message: 'x', status: 403, statusText: 'FORBIDDEN' },
};
const wrongCodeRefusal = {
  data: null,
  error: { code: 'INVALID_CODE', message: 'x', status: 401, statusText: 'UNAUTHORIZED' },
};

function renderChallenge() {
  return renderWithIntl(
    <TwoFactorChallenge
      email="ada@example.com"
      callbackURL="/items"
      methods={['totp', 'otp']}
      trustDeviceDays={30}
      otpPeriodMinutes={10}
    />,
  );
}

/** Open the view the reader answers from, the way they would. */
async function openView(view: 'totp' | 'email' | 'backup') {
  if (view === 'totp') return;
  fireEvent.click(screen.getByRole('button', { name: /try another way/i }));
  if (view === 'backup') {
    fireEvent.click(await screen.findByRole('button', { name: /recovery code/i }));
    return;
  }
  sendOtp.mockResolvedValue({ data: { status: true }, error: null });
  fireEvent.click(await screen.findByRole('button', { name: /email a code/i }));
}

async function submitCode(code: string) {
  const input = await screen.findByRole('textbox');
  fireEvent.change(input, { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: /^verify$/i }));
}

const verifierFor = { totp: verifyTotp, email: verifyOtp, backup: verifyBackupCode };

// MOTIR-12630. The account was suspended after the password step and before
// the code: the code verifies, the plugin calls `session.create`, and the
// suspension guard refuses it with `ACCOUNT_SUSPENDED`. Telling the reader
// their correctly-typed code is wrong sends them to fix a phone clock or ask
// for a fresh email over an account they cannot use.
describe.each(['totp', 'email', 'backup'] as const)(
  'a suspended account on the %s view',
  (view) => {
    it('reads the account-suspended message the password step shows', async () => {
      verifierFor[view].mockResolvedValue(suspendedRefusal);
      renderChallenge();
      await openView(view);

      await submitCode('123456');

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe(SUSPENDED);
      expect(assignedHref).toBeUndefined();
      // The form is usable again, like after any other refusal.
      expect(
        (screen.getByRole('button', { name: /^verify$/i }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });

    it('still shows this view’s own message for a wrong code', async () => {
      verifierFor[view].mockResolvedValue(wrongCodeRefusal);
      renderChallenge();
      await openView(view);

      await submitCode('000000');

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).not.toBe(SUSPENDED);
      const en = enMessages.auth.twoFactor.errors;
      expect(alert.textContent).toBe(
        view === 'email' ? en.expired : view === 'backup' ? en.backup : en.totp,
      );
    });
  },
);
