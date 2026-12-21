import { NextResponse } from 'next/server';
import { NotPlatformStaffError } from '@/lib/platform/errors';
import { platformAlarmReadService } from '@/lib/services/platformAlarmReadService';

// The alarms read (MOTIR-13115): current and past alarms with the raised
// provider-capacity alerts. Transport only.
//
// ⚠️ THE SESSION GATE, NEVER `ideasGate`: a bearer token alone does not reach this
// route. A caller who is not staff gets the console's not-found
// (`docs/decisions/platform-staff-auth.md` §2) and no alarm.

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function GET() {
  try {
    return NextResponse.json(await platformAlarmReadService.listAlarms(), { headers: NO_STORE });
  } catch (err) {
    if (err instanceof NotPlatformStaffError) {
      return NextResponse.json({ code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE });
    }
    throw err;
  }
}
