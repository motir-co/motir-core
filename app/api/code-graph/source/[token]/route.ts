import { NextResponse } from 'next/server';
import {
  CodeGraphSourceNotFoundError,
  CodeGraphSourceUnavailableError,
} from '@/lib/codeGraph/errors';
import { codeGraphSourceDoorService } from '@/lib/services/codeGraphSourceDoorService';

// GET /api/code-graph/source/<token> — THE CODE-GRAPH SOURCE DOOR (MOTIR-12694;
// `lib/codeGraph/sourceDoor.ts` says why it exists).
//
// ⚠️ NO SESSION, BY DESIGN. The caller is motir-codegraph's fetcher, which holds no
// Motir credential and must hold no host credential. The TOKEN is the credential:
// signed by this app, naming one repository at one commit, with an expiry. Like a
// pre-signed object URL, holding the address is what authorizes the read, and the
// read is exactly that one archive.
//
// Answers, which the fetcher reads by status alone:
//   302  Location: the host's archive link for that commit, resolved now
//   404  the token does not verify, or the host has no archive at that commit
//   502  the host could not be asked; the same address works on a retry
//
// The token is in the PATH, so nothing here may echo the request URL: no body names
// it and no log line carries it. `no-store` and `no-referrer` keep the address and
// the link it redirects to out of every cache and every onward request.

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ token: string }> },
): Promise<NextResponse> {
  const { token } = await params;
  try {
    const { location } = await codeGraphSourceDoorService.open(token);
    return new NextResponse(null, { status: 302, headers: { ...HEADERS, Location: location } });
  } catch (err) {
    if (err instanceof CodeGraphSourceNotFoundError) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: HEADERS });
    }
    if (err instanceof CodeGraphSourceUnavailableError) {
      return NextResponse.json({ error: 'source_unavailable' }, { status: 502, headers: HEADERS });
    }
    throw err;
  }
}
