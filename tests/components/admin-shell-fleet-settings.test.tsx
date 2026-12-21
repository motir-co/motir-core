// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { PlatformRole } from '@/generated/prisma/client';
import en from '@/messages/en.json';

/**
 * The console rail's FLEET SETTINGS row (Story MOTIR-8699 · MOTIR-8715, design
 * `platform-admin` AMENDMENT 2026-10 § Fleet settings): a superadmin sees it
 * under Operations directly after Monitoring; a support or operator principal
 * does not see it at all (the route 404s for them — the Audit log row's rule).
 */

let pathname = '/admin';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

const { AdminShell } = await import('@/app/(admin)/_components/AdminShell');

const LABELS = {
  brand: 'Motir',
  area: 'Operator console',
  groupPlatform: 'Platform',
  groupOperations: 'Operations',
  navOverview: 'Overview',
  navUsage: 'Usage & cost',
  navCosts: 'Costs',
  navTenants: 'Tenants',
  navUsers: 'Users',
  navMonitoring: 'Monitoring',
  navJobs: en.platformAdmin.shell.navJobs,
  navCredentials: en.platformAdmin.shell.navCredentials,
  navFleetSettings: en.platformAdmin.shell.navFleetSettings,
  navFleetStatus: en.platformAdmin.shell.navFleetStatus,
  navServices: en.platformAdmin.shell.navServices,
  navCapacity: en.platformAdmin.shell.navCapacity,
  navAiPlanning: 'AI planning',
  navPlanningLessons: 'Planning lessons',
  navPlannerFindings: 'Planner findings',
  navIdeas: en.platformAdmin.shell.navIdeas,
  navStarters: en.platformAdmin.shell.navStarters,
  navRunModels: 'Motir agent models',
  navModelServing: 'Model serving',
  navAlarms: 'Alarms',
  navAuditLog: 'Audit log',
  staffMarkTitle: 'Platform staff',
  staffMarkSubtitle: 'All reads audited',
  searchPlaceholder: 'Search the estate',
  footerStaff: 'Staff',
  exitToApp: 'Exit to app',
};

afterEach(cleanup);

function renderShell(role: PlatformRole, at: string) {
  pathname = at;
  render(
    <AdminShell operator={{ email: 'ops@moooon.net', role }} labels={LABELS}>
      <p>page</p>
    </AdminShell>,
  );
  return screen.getByRole('navigation', { name: 'Operator console' });
}

describe('the Fleet settings row', () => {
  it('is labelled from the catalogue', () => {
    expect(LABELS.navFleetSettings).toBe('Fleet settings');
  });

  it('is on the rail for a superadmin, after Monitoring, Jobs and Credentials', () => {
    const rail = renderShell('superadmin', '/admin');
    const row = within(rail).getByRole('link', { name: LABELS.navFleetSettings });
    expect(row.getAttribute('href')).toBe('/admin/fleet-settings');
    expect(row.getAttribute('aria-current')).toBeNull();
    const names = within(rail)
      .getAllByRole('link')
      .map((link) => link.textContent?.trim());
    // Alarms (MOTIR-13116) sits directly after Monitoring, then Jobs.
    expect(names[names.indexOf(LABELS.navMonitoring) + 1]).toBe(LABELS.navAlarms);
    expect(names[names.indexOf(LABELS.navAlarms) + 1]).toBe(LABELS.navJobs);
    // Credentials (MOTIR-9408) sits between Jobs and the superadmin rows.
    expect(names[names.indexOf(LABELS.navJobs) + 1]).toBe(LABELS.navCredentials);
    expect(names[names.indexOf(LABELS.navCredentials) + 1]).toBe(LABELS.navFleetSettings);
    expect(names[names.indexOf(LABELS.navFleetSettings) + 1]).toBe(LABELS.navFleetStatus);
    // Services (MOTIR-10890) follows it, then Provider capacity.
    expect(names[names.indexOf(LABELS.navFleetStatus) + 1]).toBe(LABELS.navServices);
  });

  it.each(['support', 'operator'] as const)('is absent for %s', (role) => {
    const rail = renderShell(role, '/admin');
    expect(within(rail).queryByRole('link', { name: LABELS.navFleetSettings })).toBeNull();
  });

  it('is lit on its page, and Monitoring is not', () => {
    const rail = renderShell('superadmin', '/admin/fleet-settings');
    expect(
      within(rail)
        .getByRole('link', { name: LABELS.navFleetSettings })
        .getAttribute('aria-current'),
    ).toBe('page');
    expect(
      within(rail).getByRole('link', { name: LABELS.navMonitoring }).getAttribute('aria-current'),
    ).toBeNull();
  });
});

// The Fleet status row (MOTIR-10886, design MOTIR-10885 Panel 1): directly
// after Fleet settings, superadmin only, lit on its page.
describe('the Fleet status row', () => {
  it('is labelled from the catalogue', () => {
    expect(LABELS.navFleetStatus).toBe('Fleet status');
  });

  it('is on the rail for a superadmin, between Fleet settings and Services', () => {
    const rail = renderShell('superadmin', '/admin');
    const row = within(rail).getByRole('link', { name: LABELS.navFleetStatus });
    expect(row.getAttribute('href')).toBe('/admin/fleet-status');
    expect(row.getAttribute('aria-current')).toBeNull();
    const names = within(rail)
      .getAllByRole('link')
      .map((link) => link.textContent?.trim());
    expect(names[names.indexOf(LABELS.navFleetSettings) + 1]).toBe(LABELS.navFleetStatus);
    expect(names[names.indexOf(LABELS.navFleetStatus) + 1]).toBe(LABELS.navServices);
  });

  it.each(['support', 'operator'] as const)('is absent for %s', (role) => {
    const rail = renderShell(role, '/admin');
    expect(within(rail).queryByRole('link', { name: LABELS.navFleetStatus })).toBeNull();
  });

  it('is lit on its page, and Fleet settings is not', () => {
    const rail = renderShell('superadmin', '/admin/fleet-status');
    expect(
      within(rail).getByRole('link', { name: LABELS.navFleetStatus }).getAttribute('aria-current'),
    ).toBe('page');
    expect(
      within(rail)
        .getByRole('link', { name: LABELS.navFleetSettings })
        .getAttribute('aria-current'),
    ).toBeNull();
  });
});
