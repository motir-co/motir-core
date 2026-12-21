import { NextResponse, type NextRequest } from 'next/server';
import { parseSnsMessage } from '@/lib/ses/sns';
import { SnsSignatureError, SnsSubscriptionConfirmError } from '@/lib/ses/errors';
import {
  AlarmNotificationsNotConfiguredError,
  AlarmTopicNotAllowedError,
} from '@/lib/platformAlarms/errors';
import { platformAlarmReceiverService } from '@/lib/services/platformAlarmReceiverService';

// POST /api/alarms/webhook (MOTIR-13115) — Amazon SNS's HTTPS delivery of
// production's CloudWatch alarm state changes (the `motir-alarms` topic). Each
// change is recorded as an alarm episode and platform staff are notified.
//
// HTTP-only (CLAUDE.md 4-layer): this route parses the body and dispatches to ONE
// service method; ALL logic — the topic check, then the SNS signature, then the
// record — lives in `platformAlarmReceiverService`. The status map is the SES
// endpoint's (`app/api/ses/webhook/route.ts`), which shares its SNS leaf:
//
//   malformed JSON → 400 · bad signature → 401 · another topic → 403 ·
//   no topic configured → 500 · subscription confirmation failed → 502 ·
//   everything else, including messages that change nothing → 200.
//
// With no alarm topic configured the door refuses every message and nothing else
// in the app changes: the topic is read at call time, never at boot.

export async function POST(req: NextRequest): Promise<Response> {
  const rawBody = await req.text();

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ code: 'ALARM_NOTIFICATION_MALFORMED_BODY' }, { status: 400 });
  }

  try {
    const message = parseSnsMessage(body);
    const result = await platformAlarmReceiverService.handleMessage(message);
    return NextResponse.json({ ok: true, result }, { status: 200 });
  } catch (err) {
    if (err instanceof SnsSignatureError) {
      return NextResponse.json({ code: 'ALARM_NOTIFICATION_INVALID_SIGNATURE' }, { status: 401 });
    }
    if (err instanceof AlarmTopicNotAllowedError) {
      return NextResponse.json({ code: err.code }, { status: 403 });
    }
    if (err instanceof AlarmNotificationsNotConfiguredError) {
      return NextResponse.json({ code: err.code }, { status: 500 });
    }
    if (err instanceof SnsSubscriptionConfirmError) {
      console.error(`[alarm-notification] ${err.message}`);
      return NextResponse.json(
        { code: 'ALARM_NOTIFICATION_SUBSCRIPTION_CONFIRM_FAILED' },
        { status: 502 },
      );
    }
    throw err;
  }
}
