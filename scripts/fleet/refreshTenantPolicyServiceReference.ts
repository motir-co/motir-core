// Refresh the committed copy of AWS's Service Authorization Reference entries for
// the tenant deploy role's policy (MOTIR-12529):
//
//   pnpm exec tsx --tsconfig tsconfig.node.json scripts/fleet/refreshTenantPolicyServiceReference.ts
//
// Re-run it when the policy names a new action (the policy suite fails until the
// copy covers it) or to pick up a change on AWS's side; the diff reads as what
// changed. What it builds and why: `tenantPolicyServiceReference.ts`.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tenantDeployPolicyDocument } from '@/lib/ciFleet/hostingTenantAccounts';
import {
  SERVICE_REFERENCE_FIXTURE,
  SERVICE_REFERENCE_SOURCE,
  buildReference,
  explicitActions,
  renderReference,
  type ServiceReference,
} from './tenantPolicyServiceReference';

async function fetchService(service: string): Promise<ServiceReference> {
  const res = await fetch(`${SERVICE_REFERENCE_SOURCE}/${service}/${service}.json`);
  if (!res.ok) throw new Error(`${service}: HTTP ${res.status}`);
  return (await res.json()) as ServiceReference;
}

async function main(): Promise<void> {
  const actions = explicitActions(tenantDeployPolicyDocument().Statement);
  const reference = await buildReference(actions, fetchService);
  const out = join(process.cwd(), SERVICE_REFERENCE_FIXTURE);
  writeFileSync(out, renderReference(reference));
  // eslint-disable-next-line no-console -- the script's own one-line report
  console.log(`${Object.keys(reference).length} actions → ${out}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
