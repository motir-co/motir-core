import { requireGatewayOrg } from '@/lib/gatewaySite/access';
import {
  balanceRefusal,
  gatewayReturnAddresses,
  noStoreJson,
  readIdempotencyKey,
  readJsonBody,
  readPurchaseAmount,
  refuseOrThrow,
} from '@/lib/gatewaySite/balanceRoutes';
import { selfServeApiService } from '@/lib/services/selfServeApiService';

// /api/gateway/orgs/[orgId]/purchases (Story MOTIR-12634 · Subtask MOTIR-12986).
//
//   GET   ?cursor=  200 { purchases, nextCursor } newest first — only the cursor is read
//   POST  { amountCents } + Idempotency-Key  200 { checkoutUrl }
//
// The POST builds both Stripe return addresses on the server and stores nothing:
// the key is handed to the service, and motir-ai re-answers the same Checkout.
export async function GET(
  req: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> {
  try {
    const { orgId } = await params;
    const access = await requireGatewayOrg(req, orgId, { billing: true });
    const cursor = new URL(req.url).searchParams.get('cursor');
    const page = await selfServeApiService.listPurchases({
      actorUserId: access.person.id,
      organizationId: access.organization.id,
      ...(cursor ? { cursor } : {}),
    });
    return noStoreJson({ purchases: page.purchases, nextCursor: page.nextCursor });
  } catch (err) {
    return refuseOrThrow(err);
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> {
  try {
    const { orgId } = await params;
    const access = await requireGatewayOrg(req, orgId, { billing: true });
    const amountCents = readPurchaseAmount(await readJsonBody(req));
    const idempotencyKey = readIdempotencyKey(req);
    if (amountCents === null || idempotencyKey === null) {
      return balanceRefusal(400, 'invalid_input');
    }
    const addresses = gatewayReturnAddresses(access.organization.id);
    if (!addresses) return balanceRefusal(503, 'api_balance_unavailable');
    const started = await selfServeApiService.startPurchase({
      actorUserId: access.person.id,
      organizationId: access.organization.id,
      amountCents,
      ...addresses,
      idempotencyKey,
    });
    return noStoreJson({ checkoutUrl: started.url });
  } catch (err) {
    return refuseOrThrow(err);
  }
}
