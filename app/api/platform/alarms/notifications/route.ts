import { NextResponse, type NextRequest } from 'next/server';
import { NotPlatformStaffError } from '@/lib/platform/errors';
import { platformAlarmReadService } from '@/lib/services/platformAlarmReadService';

// The caller's own alarm notifications (MOTIR-13115). Transport only.
//
// GET   → their notifications, newest first, with the unread count.
// PATCH → mark them read: `{ "ids": [...] }` for those, no `ids` for all of them.
//
// ⚠️ THE SESSION GATE, as `../route.ts`: a caller who is not staff — including
// one just removed from staff — gets the console's not-found and nothing else.

const NO_STORE = { 'Cache-Control': 'no-store' };
const NOT_FOUND = () =>
  NextResponse.json({ code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE });

export async function GET() {
  try {
    return NextResponse.json(await platformAlarmReadService.listMyNotifications(), {
      headers: NO_STORE,
    });
  } catch (err) {
    if (err instanceof NotPlatformStaffError) return NOT_FOUND();
    throw err;
  }
}

export async function PATCH(req: NextRequest) {
  let body: unknown = {};
  const text = await req.text();
  if (text.trim() !== '') {
    try {
      body = JSON.parse(text);
    } catch {
      return NextResponse.json({ code: 'MALFORMED_BODY' }, { status: 400, headers: NO_STORE });
    }
  }
  const ids = (body as { ids?: unknown } | null)?.ids;
  if (ids !== undefined && !(Array.isArray(ids) && ids.every((id) => typeof id === 'string'))) {
    return NextResponse.json({ code: 'INVALID_IDS' }, { status: 400, headers: NO_STORE });
  }
  try {
    const result = await platformAlarmReadService.markMyNotificationsRead(
      (ids as string[] | undefined) ?? null,
    );
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof NotPlatformStaffError) return NOT_FOUND();
    throw err;
  }
}
