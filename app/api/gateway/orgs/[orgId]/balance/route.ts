import { refuseOrThrow, noStoreJson } from '@/lib/gatewaySite/balanceRoutes';
import { requireGatewayOrg } from '@/lib/gatewaySite/access';
import { selfServeApiService } from '@/lib/services/selfServeApiService';

// GET /api/gateway/orgs/[orgId]/balance (Story MOTIR-12634 · Subtask MOTIR-12986):
// the org's API balance in micro-dollars, which may be zero or below. The org id
// comes from the path alone; the gateway check (billing rights required) decides
// who may read it, fresh on every call.
//
//   200 { organizationId, balanceMicroUsd }   never cached
//   401/403 the check's refusals · 503 api_balance_unavailable
export async function GET(
  req: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> {
  try {
    const { orgId } = await params;
    const access = await requireGatewayOrg(req, orgId, { billing: true });
    const balance = await selfServeApiService.getBalance({
      actorUserId: access.person.id,
      organizationId: access.organization.id,
    });
    return noStoreJson({
      organizationId: balance.organizationId,
      balanceMicroUsd: balance.apiBalanceMicroUsd,
    });
  } catch (err) {
    return refuseOrThrow(err);
  }
}
