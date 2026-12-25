import { describe, expect, it } from 'vitest';
import {
  CLOSING_READ_SET,
  hasWorkspacePermission,
  resolveWorkspacePermissions,
} from '@/lib/permissions/resolve';
import type { WorkspacePermissionInputs } from '@/lib/permissions/resolve';
import { ROLE_GATED_PERMISSIONS, WORKSPACE_ROLE_PERMISSIONS } from '@/lib/permissions/builtinRoles';
import { canCreateProject, canDeployApp } from '@/lib/projects/access';

// The WORKSPACE-scoped resolution (Story MOTIR-13272 · MOTIR-13483): the two
// questions asked of a workspace rather than of a project — may this actor create
// a project, and may they put a directly built app online. It reads no project
// and no entry rule; everything else is the project-scoped resolution's own code.

const sorted = (set: Iterable<string>) => [...set].sort();
const custom = (...customRolePermissions: string[]): WorkspacePermissionInputs => ({
  workspaceRole: 'member',
  customRolePermissions,
});

// ⚠️ LITERAL expectations, never computed from the code under test.
const TABLE: Array<{
  actor: string;
  inputs: WorkspacePermissionInputs;
  create: boolean;
  deploy: boolean;
}> = [
  { actor: 'a Manager', inputs: { workspaceRole: 'manager' }, create: true, deploy: true },
  { actor: 'a Member', inputs: { workspaceRole: 'member' }, create: false, deploy: false },
  { actor: 'a Viewer', inputs: { workspaceRole: 'viewer' }, create: false, deploy: false },
  { actor: 'nobody', inputs: { workspaceRole: null }, create: false, deploy: false },
  {
    actor: 'nobody, whatever role array is passed',
    inputs: { workspaceRole: null, customRolePermissions: ['app:deploy', 'project:create'] },
    create: false,
    deploy: false,
  },
  {
    actor: 'a custom role listing the deploy key',
    inputs: custom('project:browse', 'app:deploy'),
    create: false,
    deploy: true,
  },
  {
    actor: 'a custom role whose stored list holds the create key',
    inputs: custom('project:browse', 'project:create'),
    create: false,
    deploy: false,
  },
  {
    actor: 'a custom role listing neither',
    inputs: custom('project:browse', 'work_item:edit'),
    create: false,
    deploy: false,
  },
  { actor: 'an empty custom role', inputs: custom(), create: false, deploy: false },
  {
    actor: 'a Manager of a closing organization',
    inputs: { workspaceRole: 'manager', organizationClosing: true },
    create: false,
    deploy: false,
  },
  {
    actor: 'a deploying custom role in a closing organization',
    inputs: { ...custom('app:deploy'), organizationClosing: true },
    create: false,
    deploy: false,
  },
];

describe('the two workspace questions', () => {
  it.each(TABLE)('$actor', ({ inputs, create, deploy }) => {
    expect(canCreateProject(inputs)).toBe(create);
    expect(canDeployApp(inputs)).toBe(deploy);
    expect(hasWorkspacePermission(inputs, 'project:create')).toBe(create);
    expect(hasWorkspacePermission(inputs, 'app:deploy')).toBe(deploy);
  });
});

describe('resolveWorkspacePermissions', () => {
  it('a built-in role holds its own set, and nothing a project would add', () => {
    expect(sorted(resolveWorkspacePermissions({ workspaceRole: 'manager' }))).toEqual(
      sorted(ROLE_GATED_PERMISSIONS),
    );
    for (const role of ['member', 'viewer'] as const) {
      expect(sorted(resolveWorkspacePermissions({ workspaceRole: role }))).toEqual(
        sorted(WORKSPACE_ROLE_PERMISSIONS[role]),
      );
    }
  });

  it('a custom role holds only the keys it lists that a custom role may hold', () => {
    const held = resolveWorkspacePermissions(
      custom('app:deploy', 'project:create', 'repository:connect', 'public_request:submit'),
    );
    expect(sorted(held)).toEqual(['app:deploy']);
    expect(sorted(resolveWorkspacePermissions(custom()))).toEqual([]);
  });

  it('a stored role array never narrows a Manager', () => {
    const held = resolveWorkspacePermissions({
      workspaceRole: 'manager',
      customRolePermissions: [],
    });
    expect(held.has('project:create')).toBe(true);
  });

  it('applies the implied permissions, as the project-scoped resolution does', () => {
    expect(sorted(resolveWorkspacePermissions(custom('work_item:delete')))).toEqual([
      'work_item:archive',
      'work_item:delete',
    ]);
  });

  it('a closing organization narrows to the read set and grants nothing new', () => {
    const manager = resolveWorkspacePermissions({
      workspaceRole: 'manager',
      organizationClosing: true,
    });
    expect(sorted(manager)).toEqual(sorted(CLOSING_READ_SET));
    const narrow = { ...custom('page:view', 'app:deploy'), organizationClosing: true };
    expect(sorted(resolveWorkspacePermissions(narrow))).toEqual(['page:view']);
  });
});
