import { NextResponse } from 'next/server';
import { requireGatewayPerson } from '@/lib/gatewaySite/access';
import { GatewayAccessError, gatewayAccessResponse } from '@/lib/gatewaySite/errors';
import { gatewayAccountService } from '@/lib/services/gatewayAccountService';

// GET /api/gateway/account (Story MOTIR-12632 · Subtask MOTIR-12642) — what the
// gateway website's server asks with a person's gateway access token: who signed
// in, and every org they belong to, from which the person chooses one.
//
// BEARER ONLY, and deliberately not a `/api/v1` operation: the token is the
// gateway website's (client `motir-gateway`, resource `/api/gateway`), not a
// personal access token, and it carries no permission keys — the person, their
// org roles and whether they are a platform superadmin are the whole grant
// (`docs/decisions/permission-inventory.md` R105).
//
//   200 { person, organizations }   never cached
//   401 { code: unauthorized }      no usable gateway token, whatever the reason
//   403 { code: account_suspended } the person's account is suspended
export async function GET(req: Request): Promise<Response> {
  try {
    const person = await requireGatewayPerson(req);
    const account = await gatewayAccountService.readAccount(person);
    return NextResponse.json(account, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err instanceof GatewayAccessError) return gatewayAccessResponse(err);
    throw err;
  }
}
