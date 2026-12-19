import { requireGatewayOrg } from '@/lib/gatewaySite/access';
import { noStoreJson, refuseSelfServe, selfServeRefusal } from '@/lib/gatewaySite/selfServeRoutes';
import { selfServeApiService } from '@/lib/services/selfServeApiService';

// DELETE /api/gateway/orgs/[orgId]/keys/[keyId] (Story MOTIR-12635 · Subtask
// MOTIR-13043): revoke one of the org's own keys. 200 { keyId, revoked } — `revoked`
// is false for a key already revoked. A segment that is no positive safe integer
// cannot name a key, so it answers 404 key_not_found before any service call.
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ orgId: string; keyId: string }> },
): Promise<Response> {
  try {
    const { orgId, keyId: rawKeyId } = await params;
    const access = await requireGatewayOrg(req, orgId, { billing: true });
    const keyId = /^[0-9]+$/.test(rawKeyId) ? Number(rawKeyId) : NaN;
    if (!Number.isSafeInteger(keyId) || keyId <= 0) return selfServeRefusal(404, 'key_not_found');
    const revoked = await selfServeApiService.revokeKey({
      actorUserId: access.person.id,
      organizationId: access.organization.id,
      keyId,
    });
    return noStoreJson({ keyId: revoked.keyId, revoked: revoked.revoked });
  } catch (err) {
    return refuseSelfServe(err, 'keys');
  }
}
