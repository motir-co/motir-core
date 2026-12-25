// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import zhMessages from '@/messages/zh.json';

// The create-project question dialog (MOTIR-8360 / MOTIR-13109): the idea typed in it feeds
// the shared classifier; the two choices render in the shared treatment and call the one
// server action with the idea text and the binary choice.
const { recordCreateProjectChoiceAction } = vi.hoisted(() => ({
  recordCreateProjectChoiceAction: vi.fn(
    async (_idea: string, _choice: string): Promise<{ ok: false; code: string } | undefined> =>
      undefined,
  ),
}));
vi.mock('@/app/(authed)/_project-actions', () => ({ recordCreateProjectChoiceAction }));

import { CreateProjectQuestion } from '@/app/(authed)/_components/CreateProjectQuestion';

const OWN_USE = 'A booking page for my dog-walking business';
const MULTI =
  'A booking platform many dog-walking businesses use to take bookings from their own customers';

afterEach(() => {
  cleanup();
  recordCreateProjectChoiceAction.mockReset();
  recordCreateProjectChoiceAction.mockResolvedValue(undefined);
});

function renderQuestion(
  props: Partial<React.ComponentProps<typeof CreateProjectQuestion>> = {},
  opts?: Parameters<typeof renderWithIntl>[1],
) {
  return renderWithIntl(
    <CreateProjectQuestion open onOpenChange={() => {}} canCreateProject {...props} />,
    opts,
  );
}

function field() {
  return screen.getByRole('textbox', { name: 'What do you want to build?' });
}

describe('CreateProjectQuestion', () => {
  it('renders the prompt as the field label and both choices inert before any text', () => {
    renderQuestion();
    screen.getByRole('dialog');
    field();
    const build = screen.getByRole('button', { name: 'Build it directly' }) as HTMLButtonElement;
    const plan = screen.getByRole('button', { name: 'Make a plan' }) as HTMLButtonElement;
    expect(build.disabled).toBe(true);
    expect(plan.disabled).toBe(true);
    expect(document.body.textContent).not.toMatch(/prototype|recommended|suggested/i);
  });

  it('re-reads the recommendation as the text changes', () => {
    renderQuestion();
    fireEvent.change(field(), { target: { value: OWN_USE } });
    screen.getByRole('button', { name: 'Build it directly' });
    screen.getByRole('link', { name: 'Make a plan' });
    fireEvent.change(field(), { target: { value: MULTI } });
    screen.getByRole('button', { name: 'Make a plan' });
    screen.getByRole('link', { name: 'Build it directly' });
    fireEvent.change(field(), { target: { value: 'thing' } });
    expect(screen.getAllByRole('button', { name: /Build it directly|Make a plan/ })).toHaveLength(
      2,
    );
    expect(screen.queryByRole('link', { name: /Make a plan|Build it directly/ })).toBeNull();
  });

  it('submits the idea as typed with the chosen choice, even against the recommendation', async () => {
    renderQuestion();
    fireEvent.change(field(), { target: { value: OWN_USE } });
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: 'Make a plan' }));
    });
    expect(recordCreateProjectChoiceAction).toHaveBeenCalledWith(OWN_USE, 'plan');
  });

  it('shows the Record error with Retry, keeping the text, and Retry resubmits', async () => {
    recordCreateProjectChoiceAction.mockResolvedValueOnce({ ok: false, code: 'FAILED' });
    renderQuestion();
    fireEvent.change(field(), { target: { value: 'thing' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Build it directly' }));
    });
    screen.getByRole('alert');
    expect((field() as HTMLTextAreaElement).value).toBe('thing');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    });
    expect(recordCreateProjectChoiceAction).toHaveBeenCalledTimes(2);
    expect(recordCreateProjectChoiceAction).toHaveBeenLastCalledWith('thing', 'build_directly');
  });

  it('reopens with the idea and the refusal, Build refused and Plan usable', async () => {
    renderQuestion({
      initialIdea: OWN_USE,
      refusal: { code: 'no_credit', message: 'Add credit to continue.' },
    });
    expect((field() as HTMLTextAreaElement).value).toBe(OWN_USE);
    screen.getByText('Add credit to continue.');
    expect(
      (screen.getByRole('button', { name: 'Build it directly' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: 'Make a plan' }));
    });
    expect(recordCreateProjectChoiceAction).toHaveBeenCalledWith(OWN_USE, 'plan');
  });

  it('renders the zh prompt', () => {
    renderQuestion({}, { locale: 'zh', messages: zhMessages });
    screen.getByRole('textbox', { name: '你想构建什么？' });
  });
});
