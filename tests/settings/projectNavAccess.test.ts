import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AI_PLANNING_REQUIREMENT,
  PROJECT_NAV_ACCESS,
  canOfferNavDestination,
  satisfiesRequirement,
} from '@/lib/settings/projectNavAccess';
import { isPermissionKey } from '@/lib/permissions/catalog';
import { BUILTIN_ROLE_PERMISSIONS } from '@/lib/permissions/builtinRoles';
import { toSettingsNavPermissions } from '@/lib/settings/projectSettingsNav';
import { isProjectKindInScope } from '@/lib/settings/projectKindScope';

// Subtask MOTIR-2471 — ONE MAP, CONSUMED TWICE.
//
// If the settings door disappears for a member and the rest of the shell keeps
// offering rooms that turn them away, the product has not become honest — it has
// become inconsistent, which is harder to read than either extreme.
//
// The map is the design, not a convenience. Two independent conditions (one
// beside each sidebar row, one beside each palette entry) would work on the day
// they shipped and would drift, because the two surfaces are edited by different
// people for different reasons and nothing makes them compare notes. So the
// TOTALITY assertions below are the load-bearing ones: they read both surfaces'
// sources and fail if either offers an href the map does not carry.

const SIDEBAR = readFileSync(
  join(process.cwd(), 'app/(authed)/_components/SidebarNav.tsx'),
  'utf8',
);
const PALETTE = readFileSync(
  join(process.cwd(), 'app/(authed)/_components/AppCommandPalette.tsx'),
  'utf8',
);

const ADMIN = BUILTIN_ROLE_PERMISSIONS.admin;
const MEMBER = BUILTIN_ROLE_PERMISSIONS.member;
const VIEWER = BUILTIN_ROLE_PERMISSIONS.viewer;

describe('the nav-permission map', () => {
  it('names only real catalog keys, the explicit browse-only marker, or an any-of over real keys', () => {
    for (const entry of PROJECT_NAV_ACCESS) {
      const r = entry.requires;
      const ok =
        r === 'browse-only' ||
        (typeof r === 'object'
          ? r.anyOf.length > 0 && r.anyOf.every((k) => isPermissionKey(k))
          : isPermissionKey(r));
      expect(ok, `${entry.href}: ${JSON.stringify(r)}`).toBe(true);
    }
    expect(satisfiesRequirement(AI_PLANNING_REQUIREMENT, ADMIN)).toBe(true);
  });

  it('carries EVIDENCE for every entry — browse-only is a finding too', () => {
    // `browse-only` is a real answer, not a gap; what makes it an answer rather
    // than an omission is that someone opened the destination and wrote down
    // what they found. An entry with no evidence is an entry nobody checked.
    for (const entry of PROJECT_NAV_ACCESS) {
      expect(entry.evidence.length, `${entry.href} has no evidence`).toBeGreaterThan(30);
    }
  });

  it('has no duplicate hrefs', () => {
    const hrefs = PROJECT_NAV_ACCESS.map((e) => e.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it('answers FALSE for an href it does not carry — the safe failure direction', () => {
    expect(canOfferNavDestination('/not-a-route', ADMIN)).toBe(false);
  });
});

describe('the map is TOTAL over both surfaces', () => {
  // A row added later must not ship ungated by omission. These read the sources
  // rather than the rendered output so the assertion covers rows behind a
  // condition (`aiPlanningConfigured`, `canResume`) that a render might not hit.
  const hrefsIn = (source: string): string[] => {
    const region = source.slice(source.indexOf('primaryItems'), source.indexOf('rail-foot') + 1);
    return [...(region || source).matchAll(/href: '(\/[a-z0-9-]+)'/g)].map((m) => m[1]!);
  };

  it('every project-nav row the sidebar renders resolves to a map entry', () => {
    const known = new Set(PROJECT_NAV_ACCESS.map((e) => e.href));
    // The onboarding resume row is deliberately outside the map — it is gated on
    // there BEING a session of the actor's own, which is a state, not a permission.
    //
    // Docs and Legal documents no longer render from this file at all
    // (MOTIR-4239 moved both into the Help menu), so `hrefsIn(SIDEBAR)` never
    // sees either — there is nothing left here to exempt.
    const exempt = new Set(['/onboarding', '/settings/project', '/settings/workspace']);
    for (const href of hrefsIn(SIDEBAR)) {
      if (exempt.has(href) || href.startsWith('/settings/')) continue;
      expect(known.has(href), `SidebarNav offers ${href}, which the map does not carry`).toBe(true);
    }
  });

  it('the exempt PUBLIC rows sit in the UNGATED footer group, not the gated primary one', () => {
    // The exemption above is only sound while the row is outside the gate. Move
    // it into `primaryItems` and `canOfferNavDestination` answers false for an
    // href the map does not carry — the row would vanish for EVERY actor. That
    // is the right failure direction for a project surface and exactly the wrong
    // one for public documentation, so pin the section rather than trusting the
    // exemption to stay true.
    //
    // ⚠️ DOCS AND LEGAL NO LONGER RENDER FROM THIS FILE AT ALL (MOTIR-4239) —
    // both left the footer group for the Help menu, and their own coverage
    // (the configured/absent arms, the off-shell no-`active` shape) lives in
    // `tests/components/HelpMenu.test.tsx` now. What is still pinned here is
    // that neither came BACK as a literal in `SidebarNav.tsx`'s rail rows.
    const bottom = SIDEBAR.indexOf("id: 'bottom'");
    expect(bottom, 'the footer section marker moved — re-check the public rows').toBeGreaterThan(
      -1,
    );
    expect(SIDEBAR, 'a literal app-relative docs path is back in the rail').not.toContain(
      "href: '/docs'",
    );
    expect(SIDEBAR, 'a docs row is back in the rail — it belongs in the Help menu').not.toContain(
      'href: docsIndexUrl',
    );
    expect(SIDEBAR, 'a legal row is back in the rail — it belongs in the Help menu').not.toContain(
      'href: legalIndexUrl',
    );
  });

  it('every palette navigation goes through offerNav or an explicit requirement', () => {
    // The structural half: a `go('/x')` that is not wrapped is a leak, and it is
    // the shape a reviewer skims past.
    const gos = [...PALETTE.matchAll(/onSelect: \(\) => go\('(\/[a-z0-9-]+)'\)/g)].map(
      (m) => m[1]!,
    );
    const known = new Set(PROJECT_NAV_ACCESS.map((e) => e.href));
    for (const href of gos) {
      if (href.startsWith('/settings/') || href === '/onboarding') continue;
      expect(known.has(href), `the palette offers ${href}, which the map does not carry`).toBe(
        true,
      );
      expect(PALETTE, `${href} is pushed without offerNav`).toContain(`offerNav('${href}'`);
    }
  });

  it('neither surface holds a SECOND gating list', () => {
    // Both resolve through the shared map; nothing else decides a nav row.
    // A surface may pass the active project's kind (MOTIR-13166) and
    // phase (MOTIR-13855) as further arguments.
    expect(SIDEBAR).toMatch(/canOfferNavDestination\(item\.href, held(, [A-Za-z.]+)*\)/);
    expect(PALETTE).toMatch(/canOfferNavDestination\(href, held(, [A-Za-z.]+)*\)/);
  });
});

// The destinations a REGULAR project offers — the whole map minus the entries scoped
// to the build-directly kind alone (the App destination, MOTIR-13166).
const REGULAR_NAV = PROJECT_NAV_ACCESS.filter((e) =>
  isProjectKindInScope(e.projectKinds, 'regular'),
);

describe('what each built-in role is offered', () => {
  const offered = (
    held: ReadonlySet<(typeof PROJECT_NAV_ACCESS)[number]['requires']> | Set<never>,
  ) =>
    PROJECT_NAV_ACCESS.filter((e) =>
      canOfferNavDestination(e.href, held as never, 'regular', 'live'),
    ).map((e) => e.href);

  it('Releases is offered on a live project only (MOTIR-13855)', () => {
    expect(canOfferNavDestination('/releases', MEMBER as never, 'regular', 'live')).toBe(true);
    expect(canOfferNavDestination('/releases', ADMIN as never, 'regular', 'developing')).toBe(
      false,
    );
    expect(canOfferNavDestination('/releases', ADMIN as never)).toBe(false);
  });

  it('an ADMIN is offered every destination — nothing was taken away', () => {
    expect(offered(ADMIN as never)).toEqual(REGULAR_NAV.map((e) => e.href));
  });

  it('⚠️ a MEMBER now loses NOTHING — the one narrowed row was re-opened by MOTIR-1768', () => {
    // This assertion used to read *"a MEMBER loses exactly ONE row — Code health,
    // which asserts `ai:configure`"*, and it was true of a destination that no
    // longer exists. `/code-health` was an admin-only audit; `/code` is a room
    // whose FIRST section — the project's repository set and its index freshness
    // — asserts nothing past browse, and whose second section carries the
    // `ai:configure` gate INSIDE itself and renders its own admin-only state.
    //
    // ⚠️ NOTHING WAS WIDENED. `aiConventionService` still asserts `ai:configure`
    // and no member can read an audit. What changed is that gating the ROW on the
    // stricter of its two sections would have hidden the browse-reachable one
    // behind the admin-only one — the capability loss `design/code-context` §3.1
    // forbids, and the reason §2.1 puts the gate in the section rather than on
    // the row.
    const gone = REGULAR_NAV.map((e) => e.href).filter(
      (href) => !offered(MEMBER as never).includes(href),
    );
    expect(gone).toEqual([]);
  });

  it('a VIEWER loses exactly the TWO destinations that refuse them outright', () => {
    // Three became two for the same reason as above: `/code` is browse-reachable,
    // so a viewer is offered the room and meets Health's own admin-only state
    // inside it rather than being denied the door. Two became ONE with MOTIR-6332:
    // `/plans` opens on `plan:view_any`, which a viewer holds (MOTIR-6328).
    const gone = REGULAR_NAV.map((e) => e.href).filter(
      (href) => !offered(VIEWER as never).includes(href),
    );
    // One became TWO with MOTIR-6874: `/my-agents` needs `instance:use`, which a
    // viewer does not hold (agent-instances.md §8 — a viewer runs no machine).
    expect(gone.sort()).toEqual(['/my-agents', '/triage']);
  });

  it('a viewer keeps every READ surface', () => {
    for (const href of [
      '/dashboard',
      '/items',
      '/ready',
      '/boards',
      '/roadmap',
      '/backlog',
      '/reports',
      '/filters',
    ]) {
      expect(canOfferNavDestination(href, VIEWER), href).toBe(true);
    }
  });

  it('Pages opens on `page:view` — a Viewer and a Member keep it, a reader without it does not (MOTIR-7300)', () => {
    expect(canOfferNavDestination('/pages', VIEWER)).toBe(true);
    expect(canOfferNavDestination('/pages', MEMBER)).toBe(true);
    expect(canOfferNavDestination('/pages', ADMIN)).toBe(true);
    expect(canOfferNavDestination('/pages', new Set(['project:browse']) as never)).toBe(false);
    expect(
      canOfferNavDestination('/pages', new Set(['project:browse', 'page:view']) as never),
    ).toBe(true);
  });

  it('the AI entrances need `ai:plan` — a viewer is not offered them', () => {
    expect(satisfiesRequirement(AI_PLANNING_REQUIREMENT, MEMBER)).toBe(true);
    expect(satisfiesRequirement(AI_PLANNING_REQUIREMENT, VIEWER)).toBe(false);
  });

  it('an actor holding NOTHING still keeps the browse-only rows', () => {
    // The primary nav can never render empty for someone who reached this shell:
    // every actor here holds `project:browse`, and the browse-only rows follow it.
    const none = toSettingsNavPermissions([]);
    expect(offered(none as never).length).toBeGreaterThan(0);
  });
});

describe('the DISABLE family is untouched (treatment-table rows 6–8)', () => {
  it('the palette Create action is still offered — it is disabled in place, never hidden', () => {
    // The 2026-08-08 amendment widened the HIDDEN set for entry points and
    // explicitly left the in-place disabled set alone. Create is row 8.
    expect(PALETTE).toContain("id: 'create-issue'");
    expect(PALETTE, 'Create was routed through the nav gate — it should not be').not.toContain(
      "offerNav('/create'",
    );
  });
});

// ── THE ROOM DOORS (Story MOTIR-6179 · MOTIR-6332) — view-any key OR a way to act ──
describe('the Plans, Approvals and Runs doors open on the view key OR a way to act', () => {
  const held = (...keys: string[]) => new Set(['project:browse', ...keys]) as never;
  const ROOMS = [
    { href: '/plans', view: 'plan:view_any', acts: ['ai:plan', 'ai:decide_plan'] },
    {
      href: '/approvals',
      view: 'approval:view_any',
      acts: ['work_item:edit', 'approval:decide_any', 'ai:decide_plan'],
    },
    { href: '/runs', view: 'run:view_any', acts: ['work_item:edit'] },
  ] as const;

  it.each(ROOMS)(
    '$href — view key only, each act key only, both: offered; neither: not',
    (room) => {
      expect(canOfferNavDestination(room.href, held(room.view))).toBe(true);
      for (const act of room.acts) {
        expect(canOfferNavDestination(room.href, held(act)), act).toBe(true);
      }
      expect(canOfferNavDestination(room.href, held(room.view, room.acts[0]))).toBe(true);
      expect(canOfferNavDestination(room.href, held())).toBe(false);
    },
  );

  it('a built-in Viewer and Member are offered all three doors', () => {
    for (const room of ROOMS) {
      expect(canOfferNavDestination(room.href, VIEWER), `viewer ${room.href}`).toBe(true);
      expect(canOfferNavDestination(room.href, MEMBER), `member ${room.href}`).toBe(true);
    }
  });

  it('a custom role holding `project:browse` alone is offered none of the three', () => {
    for (const room of ROOMS) expect(canOfferNavDestination(room.href, held())).toBe(false);
  });

  it('the story’s Verification reader — no run key, no work_item:edit — has no Runs door', () => {
    const verification = held('plan:view_any', 'approval:view_any');
    expect(canOfferNavDestination('/runs', verification)).toBe(false);
    expect(canOfferNavDestination('/plans', verification)).toBe(true);
    expect(canOfferNavDestination('/approvals', verification)).toBe(true);
  });

  it('the /approvals door reads the ONE exported act-key set', () => {
    const src = readFileSync(join(process.cwd(), 'lib/settings/projectNavAccess.ts'), 'utf8');
    expect(src).toContain("from '@/lib/approvalGates/actPermissions'");
  });
});

describe('the project-kind axis (MOTIR-13166)', () => {
  const BUILD_DIRECTLY = 'build_directly' as const;

  it('an entry with no kind scope is offered in a regular project only — default closed', () => {
    // Releases is left out: its phase axis has a test of its own.
    const unscoped = PROJECT_NAV_ACCESS.filter(
      (e) => e.projectKinds === undefined && !e.liveProjectsOnly,
    );
    expect(unscoped.length).toBeGreaterThan(10);
    for (const e of unscoped) {
      expect(canOfferNavDestination(e.href, ADMIN), `${e.href} regular`).toBe(true);
      expect(canOfferNavDestination(e.href, ADMIN, 'regular'), `${e.href} regular`).toBe(true);
      expect(canOfferNavDestination(e.href, ADMIN, BUILD_DIRECTLY), `${e.href} build`).toBe(false);
    }
  });

  it('the App destination is offered in a build-directly project alone, to every role', () => {
    for (const held of [ADMIN, MEMBER, VIEWER]) {
      expect(canOfferNavDestination('/apps', held, BUILD_DIRECTLY)).toBe(true);
      expect(canOfferNavDestination('/apps', held)).toBe(false);
      expect(canOfferNavDestination('/apps', held, 'regular')).toBe(false);
    }
  });

  it('a per-build address under /apps resolves to the App entry (coversSubpaths)', () => {
    expect(canOfferNavDestination('/apps/build_123', ADMIN, BUILD_DIRECTLY)).toBe(true);
    expect(canOfferNavDestination('/apps/build_123', ADMIN, 'regular')).toBe(false);
  });

  it('a prefix match needs a path boundary and an entry that covers subpaths', () => {
    expect(canOfferNavDestination('/appsx', ADMIN, BUILD_DIRECTLY)).toBe(false);
    // /items does not declare coversSubpaths, so a deeper path is not carried.
    expect(canOfferNavDestination('/items/MOTIR-1', ADMIN)).toBe(false);
  });

  it('exactly Build and Build history are offered in a build-directly project', () => {
    const offered = PROJECT_NAV_ACCESS.filter((e) =>
      canOfferNavDestination(e.href, ADMIN, BUILD_DIRECTLY),
    ).map((e) => e.href);
    expect(offered).toEqual(['/apps', '/apps/history']);
  });

  it('the Build history destination is browse-only and build-directly scoped, by its own entry', () => {
    const entry = PROJECT_NAV_ACCESS.find((e) => e.href === '/apps/history')!;
    expect(entry.requires).toBe('browse-only');
    expect(entry.projectKinds).toEqual(['build_directly']);
    // Placed after the family root, and matched by its exact href rather than through it.
    expect(PROJECT_NAV_ACCESS.indexOf(entry)).toBe(
      PROJECT_NAV_ACCESS.findIndex((e) => e.href === '/apps') + 1,
    );
    for (const held of [ADMIN, MEMBER, VIEWER]) {
      expect(canOfferNavDestination('/apps/history', held, BUILD_DIRECTLY)).toBe(true);
      expect(canOfferNavDestination('/apps/history', held)).toBe(false);
      expect(canOfferNavDestination('/apps/history', held, 'regular')).toBe(false);
    }
  });
});
