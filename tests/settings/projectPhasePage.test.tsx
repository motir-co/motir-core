// @vitest-environment happy-dom
import { existsSync } from 'node:fs';
import { Suspense, type ReactElement, type ReactNode } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { db } from '@/lib/db';
import { SettingsPaneFrame } from '@/components/settings/SettingsPaneFrame';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectPhaseService } from '@/lib/services/projectPhaseService';
import { workspacesService } from '@/lib/services/workspacesService';
import { ProjectPhaseSection } from '@/app/(authed)/settings/project/phase/_components/ProjectPhaseSection';
import { createTestUser } from '../fixtures';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// THE /settings/project/phase PAGE (Story MOTIR-7137 · MOTIR-13810): the real page module
// over REAL Postgres. The session, the active project and the translator are stubbed at
// their module boundaries; the guard, the write key and the read run against stored rows.
// The card's behaviour is `tests/components/project-phase-card.test.tsx`'s.

const { getSession, redirect, getActiveProject } = vi.hoisted(() => ({
  getSession: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`redirect:${to}`);
  }),
  getActiveProject: vi.fn(),
}));

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession,
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  redirect,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const messages = (await import('@/messages/en.json')).default;
  return {
    getTranslations: async (namespace: string) =>
      createTranslator({ locale: 'en', messages, namespace } as never),
  };
});
vi.mock('@/lib/projects', () => ({ getActiveProject }));

beforeEach(async () => {
  await truncateAuthTables();
  getSession.mockResolvedValue({ user: { id: 'u' } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

type Fixture = Awaited<ReturnType<typeof makeWorkItemFixture>>;

function asActor(fx: Fixture, userId: string) {
  getActiveProject.mockResolvedValue({
    userId,
    workspaceId: fx.workspaceId,
    projectId: fx.projectId,
    project: { id: fx.projectId, identifier: fx.projectIdentifier, name: 'Acme', kind: 'regular' },
  });
}

async function page(): Promise<ReactElement<{ children: ReactNode }>> {
  const mod = await import('@/app/(authed)/settings/project/phase/page');
  return (await mod.default()) as ReactElement<{ children: ReactNode }>;
}

/** The page's `<Suspense>`: its frame, and the section it waits on. */
function boundary(tree: ReactElement<{ children: ReactNode }>) {
  const found = [tree.props.children].flat().find((c) => (c as ReactElement)?.type === Suspense);
  return found as ReactElement<{
    fallback: ReactElement;
    children: ReactElement<Parameters<typeof ProjectPhaseSection>[0]>;
  }>;
}

/** Render what the room shows once the read has answered. */
async function renderRoom() {
  const section = boundary(await page()).props.children;
  renderWithIntl((await ProjectPhaseSection(section.props)) as ReactElement);
}

describe('the Phase page', () => {
  it('sends a visitor with no session to sign-in, and one with no project to the landing', async () => {
    getSession.mockResolvedValueOnce(null);
    await expect(page()).rejects.toThrow('redirect:/sign-in');
    getActiveProject.mockResolvedValue(null);
    await expect(page()).rejects.toThrow(/^redirect:/);
    expect(redirect).toHaveBeenCalledTimes(2);
  });

  it('waits on the read under its real header, behind the settings family’s frame', async () => {
    const fx = await makeWorkItemFixture();
    asActor(fx, fx.ctx.userId);
    const read = vi.spyOn(projectPhaseService, 'getProjectPhase');
    const tree = await page();
    expect(boundary(tree).props.fallback.type).toBe(SettingsPaneFrame);
    // Nothing above the boundary waited on the phase.
    expect(read).not.toHaveBeenCalled();
    const [header] = tree.props.children as ReactElement[];
    renderWithIntl(header!);
    expect(screen.getByRole('heading', { level: 1, name: 'Phase' })).toBeTruthy();
    expect(existsSync('app/(authed)/settings/project/phase/loading.tsx')).toBe(false);
  });

  it('gives an administrator the control, on the stored phase', async () => {
    const fx = await makeWorkItemFixture();
    asActor(fx, fx.ctx.userId);
    await renderRoom();
    expect(screen.getByRole('button', { name: 'Developing' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('lets a member who can only browse read it, with no control', async () => {
    const fx = await makeWorkItemFixture();
    await projectPhaseService.setProjectPhase({
      key: fx.projectIdentifier,
      ctx: fx.ctx,
      phase: 'live',
    });
    const member = await createTestUser();
    await workspacesService.addMember({ userId: member.id, workspaceId: fx.workspaceId });
    asActor(fx, member.id);
    await renderRoom();
    expect(screen.getByText('Live')).toBeTruthy();
    expect(screen.getByText('Read-only')).toBeTruthy();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('refuses an actor who cannot browse, with the room’s own words and no read', async () => {
    const fx = await makeWorkItemFixture();
    asActor(fx, fx.ctx.userId);
    vi.spyOn(projectAccessService, 'getPermissions').mockResolvedValue(new Set() as never);
    const read = vi.spyOn(projectPhaseService, 'getProjectPhase');
    renderWithIntl(await page());
    expect(document.body.textContent).toContain(
      'Whether this project is developing or live is shown to people who can browse this project.',
    );
    expect(screen.queryByRole('heading', { level: 1, name: 'Phase' })).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('shows the failed read in place of the card', async () => {
    const fx = await makeWorkItemFixture();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderWithIntl(
      (await ProjectPhaseSection({
        projectKey: 'NOPE',
        actor: fx.ctx,
        canChange: true,
      })) as ReactElement,
    );
    expect(screen.getByTestId('project-phase-load-error')).toBeTruthy();
    expect(screen.queryByTestId('project-phase-card')).toBeNull();
  });
});
