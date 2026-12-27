// @vitest-environment happy-dom
// The Apps room's three branches the story gate does not reach (Story MOTIR-13080): the read
// error's Try again, the page with no active project, and the route passing on a failure it
// does not recognise. Nothing here reads the database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import en from '@/messages/en.json';

const { refresh, getSession, getActiveProject, getWorkspaceContext, listRunningAppsPage } =
  vi.hoisted(() => ({
    refresh: vi.fn(),
    getSession: vi.fn(),
    getActiveProject: vi.fn(),
    getWorkspaceContext: vi.fn(),
    listRunningAppsPage: vi.fn(),
  }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), prefetch: vi.fn() }),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }),
}));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession,
}));
vi.mock('@/lib/projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/projects')>()),
  getActiveProject,
}));
vi.mock('@/lib/workspaces', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspaces')>()),
  getWorkspaceContext,
}));
vi.mock('@/lib/auth/requireCompliantSession', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/requireCompliantSession')>();
  return {
    ...real,
    requireCompliantWorkspaceContext: async () => ({
      ok: true as const,
      ctx: { userId: 'u', workspaceId: 'w' },
    }),
  };
});
vi.mock('@/lib/services/appsRoomService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/appsRoomService')>()),
  appsRoomService: { listRunningAppsPage },
}));

import { GET } from '@/app/api/projects/[key]/apps/route';
import { AppsReadError } from '@/app/(authed)/settings/project/apps/_components/AppsReadError';
import AppsPage from '@/app/(authed)/settings/project/apps/page';
import { NO_PROJECT_PATH } from '@/lib/navigation/landing';

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
});

describe('the read error', () => {
  it('refreshes the route when Try again is chosen, and nothing before', () => {
    renderWithIntl(<AppsReadError />);
    const state = screen.getByTestId('apps-read-error');
    expect(state.textContent).toContain(en.settings.apps.error.title);
    expect(state.textContent).toContain(en.settings.apps.error.body);
    expect(refresh).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: en.settings.apps.error.retry }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('the page', () => {
  it('sends a signed-in person with no project to the no-project page', async () => {
    getSession.mockResolvedValue({ user: { id: 'u' } });
    getActiveProject.mockResolvedValue(null);
    await expect(AppsPage()).rejects.toThrow(`REDIRECT:${NO_PROJECT_PATH}`);
  });
});

describe('the route', () => {
  it('passes on a failure it does not recognise instead of answering a list', async () => {
    listRunningAppsPage.mockRejectedValue(new Error('the database went away'));
    await expect(
      GET(new Request('http://localhost/api/projects/ALP/apps'), {
        params: Promise.resolve({ key: 'ALP' }),
      }),
    ).rejects.toThrow('the database went away');
    expect(listRunningAppsPage).toHaveBeenCalledWith('ALP', null, {
      userId: 'u',
      workspaceId: 'w',
    });
  });
});
