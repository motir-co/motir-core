import type {
  ProjectAccessMode,
  WorkspaceAccessScope,
  WorkspaceRole,
} from '@/generated/prisma/client';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PermissionKey } from '@/lib/permissions/catalog';
import { WORKSPACE_ROLE_PERMISSIONS } from '@/lib/permissions/builtinRoles';
import {
  canEnter,
  resolvePermissions,
  SYSTEM_OPERATOR_PERMISSIONS,
} from '@/lib/permissions/resolve';

// THE SYSTEM OPERATOR GRANT (MOTIR-12452) — the pure half, and the guard that
// keeps it on the one operator path it exists for.
//
// The AWS deploy check creates and removes its own repository in a staging
// project of Motir's own workspace, where the Motir system account is seeded as a
// plain `member` and so holds no `repository:manage`. The operator context adds
// that one key for the system account alone (`projectAccessService` asks
// `isMotirSystemUser` before it passes the grant to the policy; its DB half is
// `tests/hosting/awsDeployCheckRepositoryService.test.ts` and
// `tests/permissions/systemOperatorGrant.integration.test.ts`).

const MODES: ProjectAccessMode[] = ['workspace', 'members', 'public'];
const ROLES: Array<WorkspaceRole | null> = [null, 'manager', 'member', 'viewer'];
const SCOPES: WorkspaceAccessScope[] = ['full', 'limited'];

function* allInputs() {
  for (const accessMode of MODES)
    for (const workspaceRole of ROLES)
      for (const scope of SCOPES)
        for (const addedToProject of [false, true])
          yield {
            accessMode,
            workspaceRole,
            accessScope: workspaceRole == null ? null : scope,
            addedToProject,
          };
}

const GRANT: readonly PermissionKey[] = ['repository:manage'];

describe('the system operator set', () => {
  it('is exactly repository:manage — a key is added only with the path that needs it', () => {
    expect([...SYSTEM_OPERATOR_PERMISSIONS]).toEqual(['repository:manage']);
  });

  it('is not something a member already holds (otherwise the grant would be moot)', () => {
    expect(WORKSPACE_ROLE_PERMISSIONS.member).not.toContain('repository:manage');
  });
});

describe('resolvePermissions with systemOperatorGrant', () => {
  it('adds the operator keys to an ENTRANT and changes nothing else', () => {
    for (const input of allInputs()) {
      const without = resolvePermissions(input);
      const withGrant = resolvePermissions({ ...input, systemOperatorGrant: GRANT });
      const expected = new Set(without);
      if (canEnter(input)) for (const key of GRANT) expected.add(key);
      expect([...withGrant].sort(), JSON.stringify(input)).toEqual([...expected].sort());
    }
  });

  it('is never a way INTO a project: a non-entrant gains nothing', () => {
    const outsider = {
      accessMode: 'members' as const,
      workspaceRole: 'member' as const,
      accessScope: 'full' as const,
      addedToProject: false,
    };
    expect(canEnter(outsider)).toBe(false);
    expect(resolvePermissions({ ...outsider, systemOperatorGrant: GRANT }).size).toBe(0);
  });

  it('drops a key outside the operator set rather than granting it', () => {
    const member = {
      accessMode: 'workspace' as const,
      workspaceRole: 'member' as const,
      accessScope: 'full' as const,
      addedToProject: false,
    };
    const widened = resolvePermissions({
      ...member,
      systemOperatorGrant: ['project:administer', 'member:manage', 'repository:manage'],
    });
    expect(widened.has('project:administer')).toBe(false);
    expect(widened.has('member:manage')).toBe(false);
    expect(widened.has('repository:manage')).toBe(true);
  });

  it('is taken away by a closing organization, like every other write key', () => {
    const member = {
      accessMode: 'workspace' as const,
      workspaceRole: 'member' as const,
      accessScope: 'full' as const,
      addedToProject: false,
      organizationClosing: true,
    };
    expect(
      resolvePermissions({ ...member, systemOperatorGrant: GRANT }).has('repository:manage'),
    ).toBe(false);
  });

  it('an empty grant is the same as none', () => {
    for (const input of allInputs()) {
      expect([...resolvePermissions({ ...input, systemOperatorGrant: [] })].sort()).toEqual(
        [...resolvePermissions(input)].sort(),
      );
    }
  });
});

// ── The guard: who may BUILD a context carrying the grant ───────────────────
//
// The grant widens, so it may be built on an operator path only — never from
// request-driven code. Its builder is `motirSystemOperatorContext`
// (`lib/ai/serviceAuth.ts`), and its one caller is the AWS deploy check. A new
// caller is a deliberate decision: add it here with its reason.

const ROOT = join(__dirname, '..', '..');
const SCANNED = ['app', 'lib', 'scripts', 'hosting', 'components'];

/** File → why it may name the builder or set the field. */
const ALLOWED: Record<string, string> = {
  'lib/ai/serviceAuth.ts': 'the builder itself',
  'lib/services/awsDeployCheckRepositoryService.ts':
    'the AWS deploy check — operator tooling run from a worker task (MOTIR-12452)',
};

/** Files that NAME the field to declare or honour it, never to set it. */
const DECLARES = new Set([
  'lib/workItems/serviceContext.ts',
  'lib/services/projectAccessService.ts',
  'lib/permissions/resolve.ts',
]);

function walk(dir: string, hit: (p: string) => void): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, hit);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(name)) hit(p);
  }
}

describe('who builds a system operator context', () => {
  it('only the allowed files name the builder or set the grant', () => {
    const offenders: string[] = [];
    for (const root of SCANNED) {
      walk(join(ROOT, root), (p) => {
        const file = relative(ROOT, p).split('\\').join('/');
        if (DECLARES.has(file) || file in ALLOWED) return;
        const code = readFileSync(p, 'utf8');
        if (/motirSystemOperatorContext|systemOperatorGrant/.test(code)) offenders.push(file);
      });
    }
    expect(offenders, 'a new operator path must be added to ALLOWED with its reason').toEqual([]);
  });

  it('every allowed file still uses it (no stale entry)', () => {
    for (const file of Object.keys(ALLOWED)) {
      expect(readFileSync(join(ROOT, file), 'utf8')).toMatch(/motirSystemOperatorContext/);
    }
  });
});
