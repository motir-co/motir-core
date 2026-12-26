import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APP_SURFACE_ROUTE_PATH,
  projectAppSurfaceHref,
} from '@/lib/settings/projectAppSurfaceHref';
import { PROJECT_SETTINGS_ROOT } from '@/lib/settings/projectSettingsNav';

// THE APP SURFACE'S ADDRESS (Story MOTIR-13134 · MOTIR-13453). One helper builds it,
// so the rail, the ⌘K palette and any later link to an app agree on where it lives.

describe('projectAppSurfaceHref', () => {
  it('addresses an app below the project settings root', () => {
    expect(projectAppSurfaceHref('cmabc123')).toBe('/settings/project/app/cmabc123');
    expect(projectAppSurfaceHref('cmabc123').startsWith(`${PROJECT_SETTINGS_ROOT}/`)).toBe(true);
  });

  it('fills the route template in, one segment for one app', () => {
    const [prefix] = APP_SURFACE_ROUTE_PATH.split('[appId]');
    expect(APP_SURFACE_ROUTE_PATH).toBe(`${prefix}[appId]`);
    expect(projectAppSurfaceHref('build_1')).toBe(`${prefix}build_1`);
  });

  it('keeps an id that is not address-safe inside its one segment', () => {
    const href = projectAppSurfaceHref('a/b?c#d e');
    expect(href).toBe('/settings/project/app/a%2Fb%3Fc%23d%20e');
    expect(href.split('/')).toHaveLength(5);
  });

  it('the template names the page that ships', () => {
    const page = join(process.cwd(), 'app/(authed)', `${APP_SURFACE_ROUTE_PATH}/page.tsx`);
    expect(readFileSync(page, 'utf8')).toContain("guardSettingsPage('app'");
  });
});

describe('the address is written in ONE place', () => {
  const read = (file: string) => readFileSync(join(process.cwd(), file), 'utf8');

  it.each([
    ['app/(authed)/_components/SidebarNav.tsx'],
    ['app/(authed)/_components/AppCommandPalette.tsx'],
    ['app/(authed)/layout.tsx'],
    ['app/(authed)/settings/project/app/[appId]/not-found.tsx'],
  ])('%s types neither the template nor an app address', (file) => {
    const source = read(file);
    expect(source).not.toContain('/settings/project/app');
    expect(source).not.toContain('[appId]');
  });

  it('the rail and the palette resolve every settings address through the registry', () => {
    for (const file of [
      'app/(authed)/_components/SidebarNav.tsx',
      'app/(authed)/_components/AppCommandPalette.tsx',
    ]) {
      expect(read(file), file).toContain('settingsEntryHref(entry, { appId: projectAppId })');
    }
  });
});
