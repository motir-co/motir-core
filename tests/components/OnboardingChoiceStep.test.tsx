// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import enMessages from '@/messages/en.json';
import zhMessages from '@/messages/zh.json';

// The choice step (Story MOTIR-8360 / MOTIR-13105): every state the design draws, driven
// through a mocked `recordChoiceAction`. Success is the action's own redirect, so the
// mock simply resolves undefined; a failure resolves `{ ok: false }` or rejects.
const { recordChoiceAction } = vi.hoisted(() => ({
  recordChoiceAction: vi.fn(
    async (_form: FormData): Promise<{ ok: false; code: string } | undefined> => undefined,
  ),
}));
vi.mock('@/app/(onboarding)/onboarding/actions', () => ({ recordChoiceAction }));

import { OnboardingChoiceStep } from '@/components/onboarding/OnboardingChoiceStep';

const IDEA = 'A booking page for my dog-walking business';

afterEach(() => {
  cleanup();
  recordChoiceAction.mockReset();
  recordChoiceAction.mockResolvedValue(undefined);
});

function renderStep(
  props: Partial<React.ComponentProps<typeof OnboardingChoiceStep>> = {},
  opts?: Parameters<typeof renderWithIntl>[1],
) {
  return renderWithIntl(
    <OnboardingChoiceStep
      ideaText={IDEA}
      recommendation={null}
      blocked={null}
      canCreateProject
      {...props}
    />,
    opts,
  );
}

describe('OnboardingChoiceStep', () => {
  it('shows the idea recap unchanged and exactly two choices, no marker words', () => {
    const { container } = renderStep();
    const recap = screen.getByRole('group', { name: 'Carried over from your idea' });
    expect(recap.textContent).toContain(IDEA);
    expect(screen.getAllByRole('button')).toHaveLength(2);
    const text = container.textContent ?? '';
    expect(text).not.toMatch(/recommended|suggested|default|prototype/i);
    expect(container.querySelector('input,textarea')).toBeNull();
  });

  it('Equal-choice layout: two buttons in DOM order Build then Plan', () => {
    const { container } = renderStep({ recommendation: null });
    expect(container.querySelector('[data-layout="equal"]')).not.toBeNull();
    const names = screen.getAllByRole('button').map((b) => b.textContent);
    expect(names).toEqual(['Build it directly', 'Make a plan']);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('Build leads: Build is the button, Plan the link', () => {
    renderStep({ recommendation: 'build_directly' });
    screen.getByRole('button', { name: 'Build it directly' });
    screen.getByRole('link', { name: 'Make a plan' });
    expect(screen.queryByRole('button', { name: 'Make a plan' })).toBeNull();
  });

  it('Plan leads: the two swap', () => {
    renderStep({ recommendation: 'plan' });
    screen.getByRole('button', { name: 'Make a plan' });
    screen.getByRole('link', { name: 'Build it directly' });
  });

  it('nothing is submitted on mount', () => {
    renderStep({ recommendation: 'plan' });
    expect(recordChoiceAction).not.toHaveBeenCalled();
  });

  it('picking the choice that is NOT recommended submits that choice with the idea', async () => {
    renderStep({ recommendation: 'build_directly' });
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: 'Make a plan' }));
    });
    expect(recordChoiceAction).toHaveBeenCalledTimes(1);
    const form = recordChoiceAction.mock.calls[0]![0];
    expect(form.get('choice')).toBe('plan');
    expect(form.get('idea')).toBe(IDEA);
  });

  it('pending: the picked control is busy, the other inert, and a status is announced', async () => {
    let release!: () => void;
    recordChoiceAction.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(undefined))),
    );
    renderStep({ recommendation: 'build_directly' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Build it directly' }));
    });
    const build = screen.getByRole('button', { name: 'Build it directly' });
    expect(build.getAttribute('aria-busy')).toBe('true');
    expect((build as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('link', { name: 'Make a plan' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    screen.getByRole('status');
    expect(screen.getByRole('status').textContent).toBe('Saving your choice…');
    await act(async () => release());
  });

  it('Record error: alert, focus on Retry, recap unchanged, Retry resubmits the same pick', async () => {
    recordChoiceAction.mockResolvedValueOnce({ ok: false, code: 'FAILED' });
    renderStep({ recommendation: 'build_directly' });
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: 'Make a plan' }));
    });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain("We couldn't save your choice.");
    const retry = screen.getByRole('button', { name: 'Try again' });
    await waitFor(() => expect(document.activeElement).toBe(retry));
    expect(screen.getByRole('group').textContent).toContain(IDEA);
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(recordChoiceAction).toHaveBeenCalledTimes(2);
    expect(recordChoiceAction.mock.calls[1]![0].get('choice')).toBe('plan');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a rejected action call drives the same Record error', async () => {
    recordChoiceAction.mockRejectedValueOnce(new Error('500'));
    renderStep({ recommendation: null });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Build it directly' }));
    });
    screen.getByRole('alert');
  });

  it('Blocked: notice with the refusal beside Build, Build refused, Plan still picks', async () => {
    renderStep({
      recommendation: 'build_directly',
      blocked: { code: 'no_credit', message: 'Credit runs out on the 3rd.' },
    });
    screen.getByText("You can't build it directly right now");
    screen.getByText('Credit runs out on the 3rd.');
    const build = screen.getByRole('button', { name: 'Build it directly' }) as HTMLButtonElement;
    expect(build.disabled).toBe(true);
    expect(build.getAttribute('aria-describedby')).toBe(screen.getByRole('status').id);
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: 'Make a plan' }));
    });
    expect(recordChoiceAction.mock.calls[0]![0].get('choice')).toBe('plan');
  });

  it.each([['plan'], ['build_directly'], [null]] as const)(
    'Blocked renders in the %s lead and the exhausted reason uses its own heading',
    (recommendation) => {
      renderStep({ recommendation, blocked: { code: 'budget_exhausted', message: 'Why.' } });
      screen.getByText('Your budget is used up');
      screen.getByText('Why.');
    },
  );

  it.each([
    ['en', enMessages],
    ['zh', zhMessages],
  ] as const)('Blocked at the live-app cap uses the cap’s own words in %s', (locale, messages) => {
    const { liveAppCap, noCredit } = messages.onboarding.choice.blocked;
    renderStep(
      { recommendation: 'build_directly', blocked: { code: 'live_app_cap', message: 'Why.' } },
      { locale, messages },
    );
    screen.getByText(liveAppCap.heading);
    screen.getByText(liveAppCap.body);
    screen.getByText('Why.');
    expect(screen.queryByText(noCredit.heading)).toBeNull();
  });

  it('renders the zh copy', () => {
    renderStep({ recommendation: 'plan' }, { locale: 'zh', messages: zhMessages });
    screen.getByRole('button', { name: '做一份计划' });
    screen.getByRole('link', { name: '直接构建' });
    screen.getByText('沿用你的想法');
  });
});
