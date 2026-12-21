// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { ToastProvider } from '@/components/ui/Toast';
import type { ProjectDTO } from '@/lib/dto/projects';

// The skip path (MOTIR-8360 / MOTIR-13110): Skip closes the create-project question and
// opens the shipped modal, calling no recording action and navigating nowhere; the modal
// still creates a regular project through `createProjectAction`.
const { push, refresh, replace } = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh, replace }),
  usePathname: () => '/dashboard',
}));

const { createProjectAction, recordCreateProjectChoiceAction, readCreateProjectChoiceAction } =
  vi.hoisted(() => ({
    createProjectAction: vi.fn(async () => ({ id: 'p2' })),
    recordCreateProjectChoiceAction: vi.fn(async () => undefined),
    readCreateProjectChoiceAction: vi.fn(async () => null),
  }));
vi.mock('@/app/(authed)/_project-actions', () => ({
  createProjectAction,
  recordCreateProjectChoiceAction,
  readCreateProjectChoiceAction,
  setActiveProjectAction: vi.fn(async () => undefined),
  archiveProjectAction: vi.fn(async () => undefined),
  startNewAiProjectAction: vi.fn(async () => undefined),
}));

import { ProjectSwitcher } from '@/app/(authed)/_components/ProjectSwitcher';

const ACME = {
  id: 'proj_acme',
  workspaceId: 'ws_1',
  name: 'Acme',
  identifier: 'ACME',
  archivedAt: null,
} as unknown as ProjectDTO;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

function renderSwitcher(aiConfigured: boolean) {
  return renderWithIntl(
    <ToastProvider>
      <ProjectSwitcher projects={[ACME]} activeProjectId={ACME.id} aiConfigured={aiConfigured} />
    </ToastProvider>,
  );
}

function openCreateRow() {
  fireEvent.click(screen.getByRole('button', { name: 'Switch project' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
}

describe('create-project question skip', () => {
  it('Skip opens the shipped modal, records nothing and navigates nowhere', async () => {
    renderSwitcher(true);
    openCreateRow();
    screen.getByRole('textbox', { name: 'What do you want to build?' });
    // Operable before any idea is typed.
    fireEvent.click(screen.getByRole('button', { name: 'Skip — create a project myself' }));

    await screen.findByLabelText('Project name');
    expect(screen.queryByRole('textbox', { name: 'What do you want to build?' })).toBeNull();
    expect(recordCreateProjectChoiceAction).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(createProjectAction).not.toHaveBeenCalled();
  });

  it('the modal reached by Skip still creates a regular project', async () => {
    renderSwitcher(true);
    openCreateRow();
    fireEvent.click(screen.getByRole('button', { name: 'Skip — create a project myself' }));
    const name = await screen.findByLabelText('Project name');
    fireEvent.change(name, { target: { value: 'Roadmap tool' } });
    await act(async () => {
      fireEvent.submit(name.closest('form')!);
    });
    await waitFor(() => expect(createProjectAction).toHaveBeenCalledTimes(1));
    expect(createProjectAction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Roadmap tool' }),
    );
  });

  it('without Motir AI the row opens the shipped modal directly, no question', async () => {
    renderSwitcher(false);
    openCreateRow();
    await screen.findByLabelText('Project name');
    expect(screen.queryByRole('textbox', { name: 'What do you want to build?' })).toBeNull();
  });

  it('reopens the question with the idea and refusal when the address carries the choice id', async () => {
    window.history.replaceState(null, '', '/dashboard?createProjectChoice=c1&x=1');
    readCreateProjectChoiceAction.mockResolvedValueOnce({
      ideaText: 'A booking page for my dog-walking business',
      refusal: { code: 'no_credit', message: 'Add credit to continue.' },
    } as never);
    renderSwitcher(true);
    await screen.findByText('Add credit to continue.');
    expect(readCreateProjectChoiceAction).toHaveBeenCalledWith('c1');
    expect(replace).toHaveBeenCalledWith('/dashboard?x=1');
    // A record that is not the caller's reads null and opens nothing.
  });

  it('opens nothing when the record cannot be read', async () => {
    window.history.replaceState(null, '', '/dashboard?createProjectChoice=nope');
    renderSwitcher(true);
    await waitFor(() => expect(readCreateProjectChoiceAction).toHaveBeenCalledWith('nope'));
    expect(screen.queryByRole('textbox', { name: 'What do you want to build?' })).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });
});
