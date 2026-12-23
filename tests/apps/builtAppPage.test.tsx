// @vitest-environment happy-dom
// MOTIR-13276 — the built app's page with its reads stubbed: which face each outcome gets,
// and that the not-found decision comes before anything streams. Ownership against real
// rows is the story's integration gate.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import en from '@/messages/en.json';
import { holdFramePages } from '../helpers/holdFramePages';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({
  refresh: vi.fn(),
  readOwnedBuild: vi.fn(),
  getApplicationForRepository: vi.fn(),
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  notFound: () => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
  },
  useRouter: () => ({ refresh: stubs.refresh }),
}));
vi.mock('@/lib/pages/projectPageContext', () => ({
  memberPageContext: async () => ({}),
  pageScope: () => ({ projectId: 'project-1', workspaceId: 'workspace-1' }),
}));
vi.mock('@/lib/services/buildProgressService', () => ({
  buildProgressService: { readOwnedBuild: stubs.readOwnedBuild },
}));
vi.mock('@/lib/services/hostedApplicationService', () => ({
  hostedApplicationService: { getApplicationForRepository: stubs.getApplicationForRepository },
}));

import BuiltAppPage from '@/app/(authed)/apps/[buildId]/page';
import { BuiltApp } from '@/app/(authed)/apps/[buildId]/_components/BuiltApp';

const copy = en.apps;

beforeEach(() => {
  vi.resetAllMocks();
  holdFramePages();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  stubs.readOwnedBuild.mockResolvedValue({ id: 'build-1', repositoryId: 'repository-1' });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Boundary = ReactElement<{ fallback: ReactElement; children: ReactElement }>;
const page = () => BuiltAppPage({ params: Promise.resolve({ buildId: 'build-1' }) });
const showApp = async (repositoryId: string | null = 'repository-1') =>
  renderWithIntl(await BuiltApp({ workspaceId: 'workspace-1', repositoryId }));

function expectRetryRefreshes(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
  expect(stubs.refresh).toHaveBeenCalledTimes(1);
}

describe('the gate', () => {
  it('reads the build for the caller’s project and answers not-found when there is none', async () => {
    stubs.readOwnedBuild.mockResolvedValue(null);
    await expect(page()).rejects.toThrow('404');
    expect(stubs.readOwnedBuild).toHaveBeenCalledWith('build-1', 'project-1', {
      workspaceId: 'workspace-1',
    });
    expect(stubs.getApplicationForRepository).not.toHaveBeenCalled();
    for (const at of ['app/(authed)/apps', 'app/(authed)/apps/[buildId]']) {
      expect(existsSync(join(process.cwd(), at, 'loading.tsx'))).toBe(false);
    }
  });

  it('shows the read error, with a retry that reads the page again, when that read throws', async () => {
    stubs.readOwnedBuild.mockRejectedValue(new Error('db down'));
    renderWithIntl(await page());
    expect(screen.getByText(copy.readError.title)).toBeTruthy();
    expect(screen.getByText(copy.readError.body)).toBeTruthy();
    expectRetryRefreshes(copy.readError.retry);
  });

  it('hands the owned build’s repository to the streamed half, over the loading state', async () => {
    const boundary = (await page()) as Boundary;
    expect(boundary.props.children.props).toEqual({
      workspaceId: 'workspace-1',
      repositoryId: 'repository-1',
    });
    renderWithIntl(boundary.props.fallback);
    expect(screen.getByRole('status').textContent).toBe(copy.appPage.openingPending);
    expect(screen.getByRole('region').getAttribute('aria-busy')).toBe('true');
  });
});

describe('the app', () => {
  it('is framed at its stored address, and is all the page holds', async () => {
    stubs.getApplicationForRepository.mockResolvedValue({ productionAddress: 'loans.example' });
    const { container } = await showApp();
    expect(stubs.getApplicationForRepository).toHaveBeenCalledWith('workspace-1', 'repository-1');
    expect(screen.getByTitle('loans.example').getAttribute('src')).toBe('https://loans.example');
    expect(container.children).toHaveLength(1);
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([copy.appPage.reload]);
  });

  it('shows the read error when the address read throws', async () => {
    stubs.getApplicationForRepository.mockRejectedValue('db down');
    await showApp();
    expect(screen.getByText(copy.readError.title)).toBeTruthy();
    expectRetryRefreshes(copy.readError.retry);
  });

  it.each([
    ['no repository', null, undefined],
    ['no hosted application', 'repository-1', null],
    ['no address', 'repository-1', { productionAddress: null }],
  ])('with %s reads as unreachable, prints no address and re-reads', async (_n, repo, app) => {
    stubs.getApplicationForRepository.mockResolvedValue(app);
    await showApp(repo);
    expect(screen.getByText(copy.appPage.unreachable)).toBeTruthy();
    expect(screen.getByText(copy.appPage.unreachableBodyNoAddress)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expectRetryRefreshes(copy.appPage.retry);
  });
});
