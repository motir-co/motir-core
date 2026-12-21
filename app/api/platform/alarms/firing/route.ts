import { NextResponse } from 'next/server';
import { NotPlatformStaffError } from '@/lib/platform/errors';
import { platformAlarmReadService } from '@/lib/services/platformAlarmReadService';

// How many alarms are on right now (MOTIR-13116) — the console rail's badge,
// refreshed as staff move between console pages. Transport only.
//
// ⚠️ THE SESSION GATE, as `../route.ts`.

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function GET() {
  try {
    return NextResponse.json(
      { firing: await platformAlarmReadService.countFiring() },
      { headers: NO_STORE },
    );
  } catch (err) {
    if (err instanceof NotPlatformStaffError) {
      return NextResponse.json({ code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE });
    }
    throw err;
  }
}
