import { requireGatewayOrg } from '@/lib/gatewaySite/access';
import { noStoreJson, refuseSelfServe, selfServeRefusal } from '@/lib/gatewaySite/selfServeRoutes';
import { selfServeApiService } from '@/lib/services/selfServeApiService';

// GET /api/gateway/orgs/[orgId]/usage?from=&to=&bucket=day|hour (Story MOTIR-12635 ·
// Subtask MOTIR-13045): spend per key and per model for one window, exactly as the
// self-serve service answers it for Motir settings. The org is the path's, settled
// by the gateway check (billing rights) BEFORE any query is read. The window rule
// (the caps, a reversed or unparseable window) is the service's; only `bucket` is
// checked here, because the service's cap table cannot refuse a value it does not
// hold. Never cached.
//
//   200 SelfServeUsageDTO · 400 invalid_window · 503 api_usage_unavailable
export async function GET(
  req: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> {
  try {
    const { orgId } = await params;
    const access = await requireGatewayOrg(req, orgId, { billing: true });
    const query = new URL(req.url).searchParams;
    const bucket = query.get('bucket');
    if (bucket !== 'day' && bucket !== 'hour') return selfServeRefusal(400, 'invalid_window');
    const usage = await selfServeApiService.getUsage({
      actorUserId: access.person.id,
      organizationId: access.organization.id,
      from: instant(query.get('from')),
      to: instant(query.get('to')),
      bucket,
    });
    return noStoreJson(usage);
  } catch (err) {
    return refuseSelfServe(err, 'usage');
  }
}

/** A query value as an instant: a missing or blank one becomes an invalid Date the service refuses. */
function instant(raw: string | null): Date {
  return raw === null || raw.trim() === '' ? new Date(NaN) : new Date(raw);
}
