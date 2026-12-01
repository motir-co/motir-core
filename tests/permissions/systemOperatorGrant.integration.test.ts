import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { motirSystemContext, motirSystemOperatorContext } from '@/lib/ai/serviceAuth';
import { PermissionDeniedError } from '@/lib/projects/errors';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { workspacesService } from '@/lib/services/workspacesService';
import { seedSystemPrincipal } from '@/scripts/plan-seed/systemPrincipal';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { createTestProject } from '../fixtures/projectFixtures';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// THE SYSTEM OPERATOR GRANT (MOTIR-12452) through `projectAccessService`'s REAL
// gate, over real Postgres. The pure policy is `systemOperatorGrant.test.ts`; this
// file proves the identity check that decides whether the policy ever sees it:
//
//   * the Motir system account, seeded a plain `member` of the workspace (the
//     production shape), is refused `repository:manage` on its bare context and
//     passes on its operator context — and gains NOTHING else from it;
//   * a PERSON's context carrying the same field gains nothing: no person and no
//     role is widened.

let fx: WorkItemFixture;
let systemUserId: string;

beforeEach(async () => {
  await truncateAuthTables();
  fx = await makeWorkItemFixture({ name: 'moooon' });
  const meta = await createTestProject({
    workspaceId: fx.workspaceId,
    actorUserId: fx.ownerId,
    identifier: 'MOTIR',
  });
  ({ userId: systemUserId } = await seedSystemPrincipal({
    workspaceId: fx.workspaceId,
    projectId: meta.id,
  }));
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('the Motir system account, seeded a member', () => {
  it('is refused repository:manage on its bare context', async () => {
    const refusal = projectAccessService.assertPermission(
      fx.projectId,
      await motirSystemContext(fx.workspaceId),
      'repository:manage',
    );
    await expect(refusal).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('holds repository:manage on its operator context, and nothing else beyond a member', async () => {
    const operator = await motirSystemOperatorContext(fx.workspaceId);
    expect(operator).toEqual({
      userId: systemUserId,
      workspaceId: fx.workspaceId,
      systemOperatorGrant: ['repository:manage'],
    });
    await expect(
      projectAccessService.assertPermission(fx.projectId, operator, 'repository:manage'),
    ).resolves.toBeUndefined();

    const bare = await projectAccessService.getPermissions(
      fx.projectId,
      await motirSystemContext(fx.workspaceId),
    );
    const widened = await projectAccessService.getPermissions(fx.projectId, operator);
    expect([...widened].filter((k) => !bare.has(k))).toEqual(['repository:manage']);
  });

  it('a grant naming a key outside the operator set adds only what the set allows', async () => {
    const ctx = {
      ...(await motirSystemContext(fx.workspaceId)),
      systemOperatorGrant: ['project:administer' as const, 'member:manage' as const],
    };
    await expect(
      projectAccessService.assertPermission(fx.projectId, ctx, 'member:manage'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe('a person carrying the field', () => {
  it('gains nothing — the grant is honoured for the system account alone', async () => {
    const person = await createTestUser({ name: 'Plain Member' });
    await workspacesService.addMember({
      userId: person.id,
      workspaceId: fx.workspaceId,
      workspaceRole: 'member',
    });
    const ctx = {
      userId: person.id,
      workspaceId: fx.workspaceId,
      systemOperatorGrant: ['repository:manage' as const],
    };
    await expect(
      projectAccessService.assertPermission(fx.projectId, ctx, 'repository:manage'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    const held = await projectAccessService.getPermissions(fx.projectId, ctx);
    expect(held.has('repository:manage')).toBe(false);
  });
});
