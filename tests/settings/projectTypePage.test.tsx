// @vitest-environment happy-dom
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';

// THE /settings/project/project-type ROOM (Story MOTIR-13098 · MOTIR-13168) —
// the real page and not-found modules; the session, the active project, the
// destination guard and the translator are stubbed at their module boundaries.
// The guard's own kind decision is `settings-destination-guard.test.tsx`'s.

const { getSession, getActiveProject, guardSettingsPage, getPermissions, redirect } = vi.hoisted(
  () => ({
    getSession: vi.fn(),
    getActiveProject: vi.fn(),
    guardSettingsPage: vi.fn(),
    getPermissions: vi.fn(),
    redirect: vi.fn((to: string) => {
      throw new Error(`redirect:${to}`);
    }),
  }),
);

vi.mock('@/lib/auth', () => ({ getSession }));
vi.mock('@/lib/projects', () => ({ getActiveProject }));
vi.mock('@/app/(authed)/settings/project/_guard', () => ({
  guardSettingsPage,
  settingsEntryKeys: () => ({ view: 'project:browse', write: 'project:administer' }),
}));
vi.mock('@/lib/services/projectAccessService', () => ({
  projectAccessService: { getPermissions },
}));
vi.mock('@/app/(authed)/_project-actions', () => ({ convertProjectToRegularAction: vi.fn() }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  redirect,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const messages = (await import('@/messages/en.json')).default;
  return {
    getTranslations: async (namespace: string) =>
      createTranslator({ locale: 'en', messages, namespace } as never),
  };
});

import ProjectTypePage from '@/app/(authed)/settings/project/project-type/page';
import ProjectTypeNotFound from '@/app/(authed)/settings/project/project-type/not-found';

beforeEach(() => {
  getSession.mockResolvedValue({ user: { id: 'u' } });
  getActiveProject.mockResolvedValue({ projectId: 'p1', userId: 'u', workspaceId: 'w' });
  guardSettingsPage.mockResolvedValue(null);
  getPermissions.mockResolvedValue(new Set(['project:browse', 'project:administer']));
  redirect.mockClear();
});
afterEach(cleanup);

describe('the Project type room', () => {
  it('redirects a signed-out visitor to sign-in', async () => {
    getSession.mockResolvedValue(null);
    await expect(ProjectTypePage()).rejects.toThrow('redirect:/sign-in');
  });

  it('redirects to the no-project state when there is no active project', async () => {
    getActiveProject.mockResolvedValue(null);
    await expect(ProjectTypePage()).rejects.toThrow(/^redirect:/);
  });

  it('asks the guard about the project-type entry and returns its refusal untouched', async () => {
    const refusal = <p>refused</p>;
    guardSettingsPage.mockResolvedValue(refusal);
    await expect(ProjectTypePage()).resolves.toBe(refusal);
    expect(guardSettingsPage).toHaveBeenCalledWith('project-type', expect.anything());
  });

  it('renders the title, the lede and the conversion card in its labelled place', async () => {
    renderWithIntl((await ProjectTypePage()) as ReactElement);
    expect(screen.getByRole('heading', { level: 1, name: 'Project type' })).toBeTruthy();
    expect(
      screen.getByText(
        'This project is built and changed from your idea. Here you can change it to a regular project.',
      ),
    ).toBeTruthy();
    const place = screen.getByRole('region', { name: 'Change to a regular project' });
    expect(within(place).getByRole('heading', { level: 2 })).toBeTruthy();
    expect(within(place).getByRole('button', { name: 'Change to a regular project' })).toBeTruthy();
    expect(getPermissions).toHaveBeenCalledWith('p1', { userId: 'u', workspaceId: 'w' });
    expect(document.body.textContent).not.toContain('Prototype');
  });

  it('shows the card without its control to a person who may only browse', async () => {
    getPermissions.mockResolvedValue(new Set(['project:browse']));
    renderWithIntl((await ProjectTypePage()) as ReactElement);
    expect(screen.getByRole('region', { name: 'Change to a regular project' })).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('the Project type not-found', () => {
  it('shows the empty state and a way back to project settings', async () => {
    renderWithIntl(await ProjectTypeNotFound());
    expect(screen.getByText('Page not found')).toBeTruthy();
    expect(screen.getByText('This settings page is not available for this project.')).toBeTruthy();
    const back = screen.getByRole('link', { name: 'Back to project settings' });
    expect(back.getAttribute('href')).toBe('/settings/project');
  });
});
