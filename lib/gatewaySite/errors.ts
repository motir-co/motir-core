import { NextResponse } from 'next/server';

// The ONE refusal of the gateway website's door (Story MOTIR-12632 · Subtask
// MOTIR-12642). Every route under `/api/gateway` refuses through it, so the
// website reads one shape — a status and `{ code }` — and words each code itself.
//
//   401 unauthorized       no usable gateway token, for ANY reason (never says which)
//   403 account_suspended  the person's account is suspended
//   403 not_a_member       not a member of the org — also an org that does not exist
//   403 org_suspended      the org is suspended
//   403 billing_required   the route needs billing rights and the person lacks them

export type GatewayAccessCode =
  | 'unauthorized'
  | 'account_suspended'
  | 'not_a_member'
  | 'org_suspended'
  | 'billing_required';

export class GatewayAccessError extends Error {
  readonly status: 401 | 403;

  constructor(readonly code: GatewayAccessCode) {
    super(`gateway access refused: ${code}`);
    this.name = 'GatewayAccessError';
    this.status = code === 'unauthorized' ? 401 : 403;
  }
}

/**
 * The response for a refusal: the status, `{ code }`, never cached, and on a
 * 401 the RFC 6750 §3 challenge, so a client library knows a bearer is wanted.
 */
export function gatewayAccessResponse(err: GatewayAccessError): NextResponse {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
  if (err.status === 401) headers['WWW-Authenticate'] = 'Bearer';
  return NextResponse.json({ code: err.code }, { status: err.status, headers });
}
