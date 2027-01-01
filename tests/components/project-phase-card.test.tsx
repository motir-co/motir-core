// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { RELEASE_TRAINS_SETTINGS_HREF } from '@/lib/settings/releaseTrainsHref';
import type { ProjectPhase } from '@/lib/dto/projects';

// The Phase room's card and its failed read (Story MOTIR-7137 · MOTIR-13810), per
// `design/settings/project-phase.mock.html`. The save is a server action, so the action
// is stubbed at its module boundary and answers the shapes it really returns.

const { setProjectPhaseAction, refresh } = vi.hoisted(() => ({
  setProjectPhaseAction: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('@/app/(authed)/settings/project/actions', () => ({ setProjectPhaseAction }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh, prefetch: vi.fn() }),
}));

import { ProjectPhaseCard } from '@/app/(authed)/settings/project/phase/_components/ProjectPhaseCard';
import { ProjectPhaseError } from '@/app/(authed)/settings/project/phase/_components/ProjectPhaseError';

beforeEach(() => {
  setProjectPhaseAction.mockReset();
  refresh.mockReset();
});
afterEach(cleanup);

const HINT = { developing: /Shipping is continuous/, live: /ships on a schedule/ } as const;
const NAME = { developing: 'Developing', live: 'Live' } as const;

const control = () => screen.getByRole('group', { name: 'Project phase' });
const option = (phase: ProjectPhase) =>
  within(control()).getByRole('button', { name: NAME[phase] }) as HTMLButtonElement;
const chosen = (phase: ProjectPhase) => option(phase).getAttribute('aria-pressed') === 'true';

async function press(el: Element) {
  await act(async () => {
    fireEvent.click(el);
  });
}

describe('an administrator', () => {
  it.each(['developing', 'live'] as const)(
    'sees both options with %s chosen, and what it means',
    (phase) => {
      renderWithIntl(<ProjectPhaseCard phase={phase} canChange />);
      const other = phase === 'live' ? 'developing' : 'live';
      expect(chosen(phase)).toBe(true);
      expect(chosen(other)).toBe(false);
      expect(screen.getByText(HINT[phase])).toBeTruthy();
      expect(screen.queryByText(HINT[other])).toBeNull();
      expect(screen.queryByText('Read-only')).toBeNull();
    },
  );

  it('saves on press, holds both options while it saves, then shows the phase the answer carries', async () => {
    let answer!: (value: unknown) => void;
    setProjectPhaseAction.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderWithIntl(<ProjectPhaseCard phase="developing" canChange />);

    await press(option('live'));
    expect(setProjectPhaseAction).toHaveBeenCalledExactlyOnceWith('live');
    expect(screen.getByRole('status').textContent).toBe('Saving…');
    expect(chosen('live')).toBe(true);
    expect(option('live').querySelector('.animate-spin')).toBeTruthy();
    expect(option('live').disabled && option('developing').disabled).toBe(true);
    expect(screen.getByText(HINT.live)).toBeTruthy();
    // Neither option can be pressed while the write is out.
    await press(option('developing'));
    expect(setProjectPhaseAction).toHaveBeenCalledTimes(1);

    await act(async () => answer({ ok: true, phase: 'live' }));
    expect(chosen('live')).toBe(true);
    expect(option('live').disabled).toBe(false);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    // The left nav offers Releases on a live project only, so the route is read again.
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('PHASE_LOCKED stays Live, says why, links to the release trains and offers no retry', async () => {
    setProjectPhaseAction.mockResolvedValue({ ok: false, code: 'PHASE_LOCKED' });
    renderWithIntl(<ProjectPhaseCard phase="live" canChange />);
    await press(option('developing'));

    const refused = screen.getByRole('alert');
    expect(refused.textContent).toContain('This project stays Live');
    expect(refused.textContent).toContain('This project has a release train');
    expect(
      within(refused).getByRole('link', { name: 'Open release trains' }).getAttribute('href'),
    ).toBe(RELEASE_TRAINS_SETTINGS_HREF);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(chosen('live')).toBe(true);
    expect(option('developing').disabled).toBe(false);
  });

  it.each([
    ['NOT_ADMIN', () => Promise.resolve({ ok: false, code: 'NOT_ADMIN' })],
    ['INVALID_PHASE', () => Promise.resolve({ ok: false, code: 'INVALID_PHASE' })],
    ['UNKNOWN', () => Promise.resolve({ ok: false, code: 'UNKNOWN' })],
    ['a call that never answered', () => Promise.reject(new Error('offline'))],
  ])(
    '%s puts the control back, says nothing changed, and retries only when asked',
    async (_, fail) => {
      setProjectPhaseAction
        .mockImplementationOnce(fail)
        .mockResolvedValueOnce({ ok: true, phase: 'live' });
      renderWithIntl(<ProjectPhaseCard phase="developing" canChange />);
      await press(option('live'));

      expect(screen.getByRole('alert').textContent).toContain(
        "Couldn't change the phase. Nothing was changed.",
      );
      expect(chosen('developing')).toBe(true);
      expect(screen.queryByText('This project stays Live')).toBeNull();
      expect(setProjectPhaseAction).toHaveBeenCalledTimes(1);

      await press(screen.getByRole('button', { name: 'Try again' }));
      expect(setProjectPhaseAction).toHaveBeenLastCalledWith('live');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(chosen('live')).toBe(true);
    },
  );
});

describe('a member who cannot change it', () => {
  it.each([
    ['developing', 'This project is being built'],
    ['live', 'This project is live and ships on a schedule.'],
  ] as const)('reads %s as a value, with no control', (phase, sentence) => {
    renderWithIntl(<ProjectPhaseCard phase={phase} canChange={false} />);
    const card = screen.getByTestId('project-phase-card');
    expect(within(card).getByText(NAME[phase])).toBeTruthy();
    expect(within(card).getByText('Read-only')).toBeTruthy();
    expect(card.textContent).toContain(sentence);
    expect(card.textContent).toContain('Only a project administrator can change the phase.');
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('a phase that could not be read', () => {
  it('says so, and Try again asks again', async () => {
    renderWithIntl(<ProjectPhaseError />);
    expect(screen.getByTestId('project-phase-load-error').textContent).toContain(
      "Couldn't load this setting.",
    );
    await press(screen.getByRole('button', { name: 'Try again' }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
