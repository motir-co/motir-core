import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findFirst, renderTree } from '../../helpers/serverPageHarness';

// Story MOTIR-6169 · MOTIR-6548 — the no-project landing (`/no-project`) and the
// shell it renders (`design/shell/no-project--limited.mock.html` S1 / S3). The
// page sends a reader who DOES resolve a project on to the signed-in landing, and
// otherwise renders the shell with the workspace's name and the create door only
// for someone `canOfferCreateProject` allows. Only the session and the service
// reads are stubbed; the page and the shell are the real modules.

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
const { getWorkspaceContext } = vi.hoisted(() => ({ getWorkspaceContext: vi.fn() }));
const { getActiveProject } = vi.hoisted(() => ({ getActiveProject: vi.fn() }));
const { canOfferCreateProject } = vi.hoisted(() => ({ canOfferCreateProject: vi.fn() }));
const { getWorkspaceSummary } = vi.hoisted(() => ({ getWorkspaceSummary: vi.fn() }));
const { resolveActiveOrganizationAsShell } = vi.hoisted(() => ({
  resolveActiveOrganizationAsShell: vi.fn(),
}));
const { redirect } = vi.hoisted(() => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`REDIRECT:${path}`);
  }),
}));

vi.mock('next/navigation', async () => ({
  ...(await import('../../helpers/serverPageHarness')).navigationHooks(),
  redirect,
}));
vi.mock('next-intl/server', async () => ({
  getTranslations: (await import('../../helpers/serverPageHarness')).serverTranslations,
}));
vi.mock('@/lib/auth', () => ({ getSession }));
vi.mock('@/lib/workspaces', () => ({ getWorkspaceContext }));
vi.mock('@/lib/projects', () => ({ getActiveProject }));
vi.mock('@/lib/workspaces/tierDisclosure.server', () => ({ resolveActiveOrganizationAsShell }));
vi.mock('@/lib/services/projectsService', () => ({
  projectsService: { canOfferCreateProject },
}));
vi.mock('@/lib/services/workspacesService', () => ({
  workspacesService: { getWorkspaceSummary },
}));

import NoProjectPage from '@/app/(authed)/no-project/page';
import { NoProjectShell } from '@/app/(authed)/_components/NoProjectShell';
import { NoProjectCreateButton } from '@/app/(authed)/_components/NoProjectCreateButton';
import { CreateProjectNotAllowed } from '@/components/projects/CreateProjectNotAllowed';
import { EmptyState } from '@/components/ui/EmptyState';

afterEach(() => {
  vi.clearAllMocks();
});

function signedIn() {
  getSession.mockResolvedValue({ user: { id: 'u1' } });
  getWorkspaceContext.mockResolvedValue({ userId: 'u1', workspaceId: 'ws1' });
  getWorkspaceSummary.mockResolvedValue({ id: 'ws1', name: 'moooon' });
}

describe('/no-project', () => {
  it('renders the shell for a reader with no project, naming the workspace', async () => {
    signedIn();
    getActiveProject.mockResolvedValue(null);
    canOfferCreateProject.mockResolvedValue(false);

    const shell = findFirst(await renderTree(NoProjectPage), NoProjectShell);
    expect(shell?.props).toEqual({ workspaceName: 'moooon', canCreateProject: false });
    expect(canOfferCreateProject).toHaveBeenCalledWith('u1', 'ws1');
  });

  it('sends a reader who DOES resolve a project on to the signed-in landing', async () => {
    signedIn();
    getActiveProject.mockResolvedValue({ projectId: 'p1' });
    await expect(renderTree(NoProjectPage)).rejects.toThrow('REDIRECT:/workbench');
  });

  it('sends a signed-out request to sign-in', async () => {
    getSession.mockResolvedValue(null);
    await expect(renderTree(NoProjectPage)).rejects.toThrow('REDIRECT:/sign-in');
  });

  // MOTIR-8777 — no workspace means the active org has none: land on that ORG,
  // never on `/sign-in`, which bounced a signed-in reader straight back here.
  function inAnEmptyOrg(role: string) {
    getSession.mockResolvedValue({ user: { id: 'u1' } });
    getWorkspaceContext.mockResolvedValue(null);
    resolveActiveOrganizationAsShell.mockResolvedValue({
      currentOrg: { organization: { id: 'o2', name: 'Nifer' }, role },
      workspaces: [],
    });
  }

  it('sends an org admin with no workspace to the org, where its first workspace is created', async () => {
    inAnEmptyOrg('owner');
    await expect(renderTree(NoProjectPage)).rejects.toThrow('REDIRECT:/settings/organization');
    expect(resolveActiveOrganizationAsShell).toHaveBeenCalledWith('u1');
  });

  it('sends a plain org member with no workspace to their account, not to sign-in', async () => {
    inAnEmptyOrg('member');
    await expect(renderTree(NoProjectPage)).rejects.toThrow('REDIRECT:/settings/account');
  });

  it('renders with an empty workspace name when the summary cannot be read', async () => {
    signedIn();
    getWorkspaceSummary.mockResolvedValue(null);
    getActiveProject.mockResolvedValue(null);
    canOfferCreateProject.mockResolvedValue(true);
    const shell = findFirst(await renderTree(NoProjectPage), NoProjectShell);
    expect(shell?.props).toEqual({ workspaceName: '', canCreateProject: true });
  });
});

describe('NoProjectShell', () => {
  it('says who can let them in, and offers NO create door to someone who may not create', async () => {
    const tree = await NoProjectShell({ workspaceName: 'moooon', canCreateProject: false });
    const empty = findFirst(tree, EmptyState)!;
    expect(empty.props['title']).toBe('title');
    expect(empty.props['action']).toBeUndefined();
    expect(findFirst(tree, NoProjectCreateButton)).toBeUndefined();
    const line = findFirst(empty.props['description'] as ReactNode, CreateProjectNotAllowed);
    expect(line?.props).toEqual({ message: 'whoCanCreate' });
  });

  it('offers the primary "Create a project" to someone who may', async () => {
    const tree = await NoProjectShell({ workspaceName: 'moooon', canCreateProject: true });
    const empty = findFirst(tree, EmptyState)!;
    const action = empty.props['action'] as React.ReactElement<{ label: string }>;
    expect(action.type).toBe(NoProjectCreateButton);
    expect(action.props.label).toBe('create');
    expect(empty.props['description']).toBe('body');
  });
});
