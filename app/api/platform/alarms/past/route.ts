import { NextResponse, type NextRequest } from 'next/server';
import { NotPlatformStaffError } from '@/lib/platform/errors';
import { AlarmCursorInvalidError } from '@/lib/platformAlarms/errors';
import { platformAlarmReadService } from '@/lib/services/platformAlarmReadService';

// The next older window of ended alarms (MOTIR-13116): `GET ?cursor=<nextCursor>`,
// the cursor the page or the previous window answered. Transport only.
//
// ⚠️ THE SESSION GATE, as `../route.ts`: a caller who is not staff gets the
// console's not-found and nothing else.

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function GET(req: NextRequest) {
  const cursor = req.nextUrl.searchParams.get('cursor');
  try {
    if (!cursor) {
      // Gate first, so a non-staff caller learns nothing about the parameter either.
      await platformAlarmReadService.countFiring();
      return NextResponse.json({ code: 'CURSOR_REQUIRED' }, { status: 400, headers: NO_STORE });
    }
    return NextResponse.json(await platformAlarmReadService.listPast(cursor), {
      headers: NO_STORE,
    });
  } catch (err) {
    if (err instanceof NotPlatformStaffError) {
      return NextResponse.json({ code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE });
    }
    if (err instanceof AlarmCursorInvalidError) {
      return NextResponse.json({ code: err.code }, { status: 400, headers: NO_STORE });
    }
    throw err;
  }
}
