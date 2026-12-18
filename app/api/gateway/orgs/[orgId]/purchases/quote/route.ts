import { requireGatewayOrg } from '@/lib/gatewaySite/access';
import {
  balanceRefusal,
  noStoreJson,
  readQuoteAmount,
  refuseOrThrow,
} from '@/lib/gatewaySite/balanceRoutes';
import { selfServeApiService } from '@/lib/services/selfServeApiService';
import { SELF_SERVE_MIN_PURCHASE_CENTS } from '@/lib/selfServeApi/fee';

// GET /api/gateway/orgs/[orgId]/purchases/quote?amountCents= (Story MOTIR-12634 ·
// Subtask MOTIR-12986): the fee and total for an amount, the settings page's own
// preview (`selfServePurchaseFee`) — this route computes nothing.
//
//   200 { amountCents, feeCents, totalCents}
//   400 invalid_input      amountCents missing or not a number
//   400 below_minimum      { minimumCents } · 400 above_maximum — the preview's verdict
export async function GET(
  req: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> {
  try {
    const { orgId } = await params;
    await requireGatewayOrg(req, orgId, { billing: true });
    const amount = readQuoteAmount(new URL(req.url).searchParams.get('amountCents'));
    if (amount === null) return balanceRefusal(400, 'invalid_input');
    const fee = selfServeApiService.previewFee(amount);
    if (!fee.ok) {
      return fee.reason === 'below_minimum'
        ? balanceRefusal(400, 'below_minimum', { minimumCents: SELF_SERVE_MIN_PURCHASE_CENTS })
        : balanceRefusal(400, fee.reason);
    }
    return noStoreJson({
      amountCents: fee.amountCents,
      feeCents: fee.feeCents,
      totalCents: fee.totalCents,
    });
  } catch (err) {
    return refuseOrThrow(err);
  }
}
