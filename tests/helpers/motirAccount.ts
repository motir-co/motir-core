import { seedSystemPrincipal } from '@/scripts/plan-seed/systemPrincipal';
import { makeWorkItemFixture } from '../fixtures';

let seq = 0;

/**
 * Provision the Motir system account as the seed does, into a separate meta tenant,
 * so it holds no membership in the workspace under test. Returns its user id.
 */
export async function seedMotirAccount(): Promise<string> {
  const n = seq++;
  const meta = await makeWorkItemFixture({ name: `Meta ${n}`, identifier: `META${n}` });
  const { userId } = await seedSystemPrincipal({
    workspaceId: meta.workspaceId,
    projectId: meta.projectId,
  });
  return userId;
}
