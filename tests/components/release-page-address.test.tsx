// @vitest-environment happy-dom
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { ReleaseNotFoundError } from '@/lib/releases/errors';
import en from '@/messages/en.json';

// Who is shown a release's page, and who is told it is missing (Story MOTIR-7139 ·
// MOTIR-13921). What the page shows is `release-page.test.tsx`.

const { ctx, getRelease, view } = vi.hoisted(() => ({
  ctx: { phase: 'live', held: new Set<string>(), permissions: vi.fn() },
  getRelease: vi.fn(),
  view: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
  },
}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (ns: 'releases' | 'projectAccess') => (key: string) =>
    (en[ns] as unknown as Record<string, string>)[key],
}));
vi.mock('@/lib/pages/projectPageContext', () => ({
  memberPageContext: async () => ({
    project: { id: 'p', identifier: 'APP', phase: ctx.phase },
    permissions: ctx.permissions,
  }),
  pageScope: () => ({ service: { userId: 'u', workspaceId: 'w' } }),
}));
vi.mock('@/lib/services/releasePageService', () => ({ releasePageService: { getRelease } }));
vi.mock('@/app/(authed)/releases/_components/ReleasePageView', () => ({
  ReleasePageView: (props: unknown) => {
    view(props);
    return null;
  },
}));

import ReleasePage, { generateMetadata } from '@/app/(authed)/releases/[releaseId]/page';

const open = (page?: string) =>
  ReleasePage({
    params: Promise.resolve({ releaseId: 'r1' }),
    searchParams: Promise.resolve(page === undefined ? {} : { page }),
  }) as Promise<ReactElement>;

beforeEach(() => {
  ctx.phase = 'live';
  ctx.held = new Set(['project:browse']);
  ctx.permissions.mockReset().mockImplementation(async () => ctx.held);
  getRelease.mockReset().mockResolvedValue({ id: 'r1' });
  view.mockReset();
});
afterEach(cleanup);

describe('the address of a release', () => {
  it('is not found on a developing project, before any permission is read', async () => {
    ctx.phase = 'developing';
    await expect(open()).rejects.toThrow('404');
    expect(ctx.permissions).not.toHaveBeenCalled();
  });

  it('without project:browse shows the no-access state, and asks for no release', async () => {
    ctx.held = new Set();
    renderWithIntl(await open());
    expect(screen.getByText(en.projectAccess.noAccessTitle)).toBeTruthy();
    expect(getRelease).not.toHaveBeenCalled();
  });

  it('is not found when the project has no such release', async () => {
    getRelease.mockRejectedValue(new ReleaseNotFoundError('r1'));
    await expect(open()).rejects.toThrow('404');
  });

  it('a read that fails is an error, never a missing release', async () => {
    getRelease.mockRejectedValue(new Error('down'));
    await expect(open()).rejects.toThrow('down');
  });

  it('opens the release at the page the address names', async () => {
    renderWithIntl(await open('3'));
    expect(getRelease).toHaveBeenCalledWith({
      key: 'APP',
      ctx: { userId: 'u', workspaceId: 'w' },
      releaseId: 'r1',
    });
    expect(view).toHaveBeenCalledWith({ projectKey: 'APP', releaseId: 'r1', startPage: 3 });
  });

  it('is titled Releases', async () => {
    expect(await generateMetadata()).toEqual({ title: 'Releases' });
  });
});
