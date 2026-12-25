// @vitest-environment happy-dom
// MOTIR-13490 — every surface that can start a project, for a person who may create one, for
// one who may not, and when that could not be read. In en and zh.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { ToastProvider } from '@/components/ui/Toast';
import type { ProjectDTO } from '@/lib/dto/projects';
import type { CreateProjectOffer } from '@/lib/projects/createProjectOffer';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({
  refresh: vi.fn(),
  replace: vi.fn(),
  record: vi.fn(async () => undefined),
  recordChoice: vi.fn(async (_form: FormData) => undefined),
  read: vi.fn(async () => ({ ideaText: 'A booking page', refusal: null })),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: stubs.refresh, replace: stubs.replace, push: vi.fn() }),
  usePathname: () => '/workbench',
}));
vi.mock('@/app/(authed)/_project-actions', () => ({
  createProjectAction: vi.fn(),
  recordCreateProjectChoiceAction: stubs.record,
  readCreateProjectChoiceAction: stubs.read,
  setActiveProjectAction: vi.fn(),
  startNewAiProjectAction: vi.fn(),
}));
vi.mock('@/app/(onboarding)/onboarding/actions', () => ({
  recordChoiceAction: stubs.recordChoice,
}));

import { CreateProjectQuestion } from '@/app/(authed)/_components/CreateProjectQuestion';
import { ProjectSwitcher } from '@/app/(authed)/_components/ProjectSwitcher';
import { OnboardingChoiceStep } from '@/components/onboarding/OnboardingChoiceStep';
import { offerUnread } from '@/lib/projects/createProjectOffer';

const LOCALES = [
  ['en', en],
  ['zh', zh],
] as const;
const ACME = {
  id: 'p1',
  workspaceId: 'w1',
  name: 'Acme',
  identifier: 'ACME',
  archivedAt: null,
} as unknown as ProjectDTO;
const IDEA = 'A booking page for my dog-walking business';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

describe.each(LOCALES)('the project dropdown (%s)', (locale, m) => {
  const open = (canCreateProject: CreateProjectOffer, projects = [ACME], aiConfigured = true) => {
    renderWithIntl(
      <ToastProvider>
        <ProjectSwitcher
          projects={projects}
          activeProjectId={projects[0]?.id ?? null}
          aiConfigured={aiConfigured}
          canCreateProject={canCreateProject}
          workspaceName="moooon"
        />
      </ToastProvider>,
      { locale, messages: m },
    );
    fireEvent.click(screen.getByRole('button', { name: m.shell.projectSwitcher.switch }));
  };
  const door = (name: string) => screen.queryByRole('button', { name });

  it('withholds both doors and says who can, with projects and with none', () => {
    for (const projects of [[ACME], []]) {
      open(false, projects);
      expect(door(m.shell.project.create)).toBeNull();
      expect(door(m.shell.project.planWithAi)).toBeNull();
      expect(screen.getAllByText(m.shell.project.whoCanCreate)).toHaveLength(1);
      cleanup();
    }
  });

  it('offers both, with no such line, to a person who may', () => {
    open(true);
    expect(door(m.shell.project.create)).toBeTruthy();
    expect(door(m.shell.project.planWithAi)).toBeTruthy();
    expect(screen.queryByText(m.shell.project.whoCanCreate)).toBeNull();
  });

  it('when that could not be read, asks through the question, which shows the error', () => {
    open(null);
    expect(door(m.shell.project.planWithAi)).toBeNull();
    fireEvent.click(door(m.shell.project.create)!);
    const dialog = within(
      screen.getByRole('dialog', { name: m.onboarding.createProjectQuestion.prompt }),
    );
    expect(dialog.getByText(m.onboarding.choice.unread)).toBeTruthy();
    expect(screen.queryByText(m.shell.project.whoCanCreate)).toBeNull();
  });
});

describe('the way back from a refused build', () => {
  const arrive = (canCreateProject: CreateProjectOffer) => {
    window.history.replaceState(null, '', '/workbench?createProjectChoice=c1&tab=all');
    return act(async () => {
      renderWithIntl(
        <ToastProvider>
          <ProjectSwitcher
            projects={[ACME]}
            activeProjectId="p1"
            aiConfigured
            canCreateProject={canCreateProject}
          />
        </ToastProvider>,
      );
    });
  };

  it('only drops the parameter for a person who may not create a project', async () => {
    await arrive(false);
    expect(stubs.replace).toHaveBeenCalledWith('/workbench?tab=all');
    expect(stubs.read).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reopens the question with the idea for a person who may', async () => {
    await arrive(true);
    expect(stubs.replace).toHaveBeenCalledWith('/workbench?tab=all');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('A booking page');
  });
});

describe.each(LOCALES)('the create-project question (%s)', (locale, m) => {
  const question = (canCreateProject: CreateProjectOffer) => (
    <CreateProjectQuestion
      open
      onOpenChange={() => {}}
      onSkip={() => {}}
      canCreateProject={canCreateProject}
    />
  );

  it('gives every way through it over to who can', () => {
    renderWithIntl(question(false), { locale, messages: m });
    expect(screen.getByRole('dialog').textContent).toContain(
      m.onboarding.createProjectQuestion.prompt,
    );
    expect(screen.getByText(m.shell.project.whoCanCreate)).toBeTruthy();
    // Close alone is left.
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows an error when it could not be read, and its retry keeps what was typed', async () => {
    const { rerender } = renderWithIntl(question(true), { locale, messages: m });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: IDEA } });
    rerender(question(null));
    expect(screen.getByText(m.onboarding.choice.unread)).toBeTruthy();
    expect(screen.queryByText(m.shell.project.whoCanCreate)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: m.apps.readError.retry }));
    });
    expect(stubs.refresh).toHaveBeenCalledTimes(1);
    rerender(question(true));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(IDEA);
  });
});

describe.each(LOCALES)('the choice after an idea (%s)', (locale, m) => {
  const step = (canCreateProject: CreateProjectOffer, over = {}) =>
    renderWithIntl(
      <OnboardingChoiceStep
        ideaText={IDEA}
        recommendation="build_directly"
        blocked={null}
        canCreateProject={canCreateProject}
        {...over}
      />,
      { locale, messages: m },
    );

  it('withholds Build it directly alone, and Make a plan still picks', async () => {
    step(false, { blocked: { code: 'no_credit', message: 'Add credit.' } });
    expect(screen.queryByText(m.onboarding.choice.build)).toBeNull();
    // A refusal of the choice that is gone goes with it.
    expect(screen.queryByText('Add credit.')).toBeNull();
    expect(screen.getByText(m.shell.project.whoCanCreate)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: m.onboarding.choice.plan }));
    });
    expect(stubs.recordChoice.mock.calls[0]![0].get('choice')).toBe('plan');
  });

  it('shows an error and no choice when it could not be read', () => {
    step(null);
    expect(screen.getByText(m.onboarding.choice.unread)).toBeTruthy();
    expect(screen.getByText(IDEA)).toBeTruthy();
    expect(screen.queryByText(m.onboarding.choice.plan)).toBeNull();
    expect(screen.queryByText(m.shell.project.whoCanCreate)).toBeNull();
  });

  it('offers both, with no such line, to a person who may', () => {
    step(true);
    expect(screen.getByText(m.onboarding.choice.build)).toBeTruthy();
    expect(screen.getByText(m.onboarding.choice.plan)).toBeTruthy();
    expect(screen.queryByText(m.shell.project.whoCanCreate)).toBeNull();
  });
});

it('a read that failed is neither yes nor no, and is logged', () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(offerUnread(new Error('down'))).toBeNull();
  expect(errors).toHaveBeenCalledTimes(1);
  errors.mockRestore();
});
