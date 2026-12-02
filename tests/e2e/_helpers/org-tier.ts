import { ORG_TIER_FIXTURE_ENV, readOrgTierFixture } from '@/lib/test-org-tier-fixture';
import { writeFixtureFileSync } from '@/lib/test-fixture-file';
import { adminDb } from './db-reset';

// Put a seeded project's ORGANISATION on a tier, through the shared tier fixture
// (`lib/test-org-tier-fixture.ts`) both the planner and the hosted-run seams read.
// Since MOTIR-12498 a project's model choices apply only while its org qualifies
// (any tier but Free and Standard), so a spec that sets a project override puts
// its org on Pro first. The write MERGES into the file: other orgs keep theirs.

export async function setProjectOrgTier(projectId: string, tierKey: string | null): Promise<void> {
  const path = process.env[ORG_TIER_FIXTURE_ENV];
  if (!path) throw new Error(`${ORG_TIER_FIXTURE_ENV} is not set`);
  const project = await adminDb.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { workspace: { select: { organizationId: true } } },
  });
  const current = readOrgTierFixture();
  writeFixtureFileSync(
    path,
    JSON.stringify({
      tiers: { ...current.tiers, [project.workspace.organizationId]: tierKey },
    }),
  );
}
