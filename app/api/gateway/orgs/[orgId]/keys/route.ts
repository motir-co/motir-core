import { requireGatewayOrg } from '@/lib/gatewaySite/access';
import { readJsonBody } from '@/lib/gatewaySite/balanceRoutes';
import {
  noStoreJson,
  readMintBody,
  refuseSelfServe,
  selfServeRefusal,
} from '@/lib/gatewaySite/selfServeRoutes';
import { selfServeApiService } from '@/lib/services/selfServeApiService';

// /api/gateway/orgs/[orgId]/keys (Story MOTIR-12635 · Subtask MOTIR-13043).
//
//   GET   200 { keys, spendUnavailable } — the org's keys, never a secret
//   POST  { name, expiresAt?, quotaMicroUsd?, models? } 200 { secret, keyId, prefix, name,
//         expiresAt, quotaMicroUsd, models } — the secret appears here and nowhere else
//
// The org is the path's, settled by the gateway check (billing rights); no project is
// ever passed. Nothing is logged, so no secret reaches a log line. Never cached.
export async function GET(
  req: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> {
  try {
    const { orgId } = await params;
    const access = await requireGatewayOrg(req, orgId, { billing: true });
    const list = await selfServeApiService.listKeys({
      actorUserId: access.person.id,
      organizationId: access.organization.id,
    });
    return noStoreJson({ keys: list.keys, spendUnavailable: list.spendUnavailable });
  } catch (err) {
    return refuseSelfServe(err, 'keys');
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> {
  try {
    const { orgId } = await params;
    const access = await requireGatewayOrg(req, orgId, { billing: true });
    const body = readMintBody(await readJsonBody(req));
    if (!body.ok) return selfServeRefusal(400, 'invalid_key_request', { field: body.field });
    const minted = await selfServeApiService.mintKey({
      actorUserId: access.person.id,
      organizationId: access.organization.id,
      name: body.name,
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
      ...(body.quotaUsd !== undefined ? { quotaUsd: body.quotaUsd } : {}),
      ...(body.models !== undefined ? { models: body.models } : {}),
    });
    return noStoreJson(minted);
  } catch (err) {
    return refuseSelfServe(err, 'keys');
  }
}
