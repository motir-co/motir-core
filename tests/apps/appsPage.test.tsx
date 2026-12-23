// @vitest-environment happy-dom
// MOTIR-13277 — the build page with its reads stubbed: the kind gate, what each read hands
// the view, and the loading and read-error faces.
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import en from '@/messages/en.json';
import { buildReading } from '../helpers/buildReading';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({
  kind: 'build_directly',
  refresh: vi.fn(),
  readProjectBuild: vi.fn(),
  readJobProgress: vi.fn(),
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  notFound: () => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
  },
  useRouter: () => ({ refresh: stubs.refresh }),
}));
vi.mock('@/lib/pages/projectPageContext', () => ({
  memberPageContext: async () => ({ project: { kind: stubs.kind } }),
  pageScope: () => ({ projectId: 'project-1', workspaceId: 'workspace-1' }),
}));
vi.mock('@/lib/services/buildProgressService', () => ({
  buildProgressService: {
    readProjectBuild: stubs.readProjectBuild,
    readJobProgress: stubs.readJobProgress,
  },
}));

import BuildPage from '@/app/(authed)/apps/page';
import { ProjectBuild } from '@/app/(authed)/apps/_components/ProjectBuild';

const scope = { workspaceId: 'workspace-1' };
const build = {
  id: 'build-1',
  generationJobId: 'job-1',
  outcome: 'launched',
  failureMessage: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  stubs.kind = 'build_directly';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  stubs.readProjectBuild.mockResolvedValue(build);
  stubs.readJobProgress.mockResolvedValue(buildReading(2));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = async () =>
  renderWithIntl(await ProjectBuild({ projectId: 'project-1', workspaceId: 'workspace-1' }));

describe('the gate', () => {
  it('answers not-found in a regular project, before any read', async () => {
    stubs.kind = 'regular';
    await expect(BuildPage()).rejects.toThrow('404');
    expect(stubs.readProjectBuild).not.toHaveBeenCalled();
  });

  it('streams the project’s build over the skeleton: a title block and five rows', async () => {
    const boundary = (await BuildPage()) as ReactElement<{
      fallback: ReactElement;
      children: ReactElement;
    }>;
    expect(boundary.props.children.props).toEqual({ projectId: 'project-1', ...scope });
    const { container } = renderWithIntl(boundary.props.fallback);
    expect(screen.getByTestId('build-page').getAttribute('aria-busy')).toBe('true');
    expect(container.querySelectorAll('[data-skeleton-title]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-skeleton-row]')).toHaveLength(5);
    expect(container.textContent).toBe('');
  });
});

describe('the build', () => {
  it('is read for the active project, and its job’s stored stages are the first paint', async () => {
    await show();
    expect(stubs.readProjectBuild).toHaveBeenCalledWith('project-1', scope);
    expect(stubs.readJobProgress).toHaveBeenCalledWith('job-1', 'project-1', scope);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      en.apps.progress.stage.designing_domain,
    );
    expect(screen.getByTestId('build-page').hasAttribute('aria-busy')).toBe(false);
  });

  it('opens the app of the project’s own build record', async () => {
    stubs.readJobProgress.mockResolvedValue(buildReading(5, { state: 'succeeded' }));
    await show();
    expect(screen.getByRole('link').getAttribute('href')).toBe(builtAppPageHref('build-1'));
  });

  it.each([
    ['no build is recorded yet', null],
    ['the build names no job yet', { ...build, generationJobId: null, outcome: 'launching' }],
  ])('is starting while %s', async (_name, row) => {
    stubs.readProjectBuild.mockResolvedValue(row);
    await show();
    expect(screen.getByRole('heading').textContent).toBe(en.apps.progress.starting);
    expect(stubs.readJobProgress).not.toHaveBeenCalled();
  });

  it.each(['readProjectBuild', 'readJobProgress'] as const)(
    'shows the read error, not an empty or a starting page, when %s throws',
    async (read) => {
      stubs[read].mockRejectedValue(new Error('db down'));
      await show();
      expect(screen.getByText(en.apps.readError.title)).toBeTruthy();
      expect(screen.getByText(en.apps.readError.body)).toBeTruthy();
      expect(screen.queryByText(en.apps.progress.starting)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: en.apps.readError.retry }));
      expect(stubs.refresh).toHaveBeenCalledTimes(1);
    },
  );
});
