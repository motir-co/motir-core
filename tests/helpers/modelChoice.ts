import { adminDb } from './adminDb';

// A project's own model choices apply only while its ORGANISATION qualifies for model
// choice (MOTIR-12498): the meta organisation whatever its tier, or Pro and above. The
// meta flag is the one qualification that needs no tier read from motir-ai, so a suite
// whose fake motir-ai serves no `/v1/admin/orgs/tiers` route qualifies its org here.
export async function qualifyOrgForModelChoice(organizationId: string): Promise<void> {
  await adminDb.organization.update({ where: { id: organizationId }, data: { isMeta: true } });
}
