import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { clearSnsCertificateCache, type SnsMessage } from '@/lib/ses/sns';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  CERT_URL,
  fetchedUrls,
  SIGNING_PUBLIC_PEM,
  signed,
  stubSnsFetch,
} from '../ses/snsFixtures';

// POST /api/alarms/webhook (MOTIR-13115) against a real Postgres: the SNS
// signature gate, the topic check, and what reaches the alarm record and the
// staff members' notifications. The SNS signature is real (a test key served as
// the certificate); only global fetch is stubbed.

type Json = ReturnType<typeof JSON.parse>;

const ALARM_TOPIC = 'arn:aws:sns:eu-west-1:123456789012:motir-alarms';

function post(body: string | SnsMessage): NextRequest {
  return new NextRequest('http://localhost:3000/api/alarms/webhook', {
    method: 'POST',
    headers: { 'content-type': 'text/plain; charset=UTF-8' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function call(body: string | SnsMessage) {
  const { POST } = await import('@/app/api/alarms/webhook/route');
  const res = await POST(post(body));
  return { status: res.status, json: (await res.json()) as Record<string, Json> };
}

function change(
  state: 'ALARM' | 'OK' | 'INSUFFICIENT_DATA',
  at: string,
  over: Record<string, unknown> = {},
) {
  return signed({
    Type: 'Notification',
    TopicArn: ALARM_TOPIC,
    Message: JSON.stringify({
      AlarmName: 'motir-codegraph-queue-depth',
      NewStateValue: state,
      NewStateReason: `Threshold Crossed at ${at}`,
      StateChangeTime: at,
      ...over,
    }),
  });
}

const alarms = () => adminDb.platformAlarm.findMany({ orderBy: { startedAt: 'asc' } });
const notifications = () =>
  adminDb.platformAlarmNotification.findMany({ orderBy: { recipientUserId: 'asc' } });

let staffIds: string[] = [];
let outsiderId = '';

describe('POST /api/alarms/webhook', () => {
  const originalTopic = process.env['ALARM_NOTIFICATION_TOPIC_ARN'];

  beforeEach(async () => {
    await truncateAuthTables();
    await adminDb.$executeRawUnsafe('TRUNCATE TABLE "platform_alarm" CASCADE');
    clearSnsCertificateCache();
    process.env['ALARM_NOTIFICATION_TOPIC_ARN'] = ALARM_TOPIC;
    stubSnsFetch();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const roles = ['support', 'operator', 'superadmin'] as const;
    staffIds = [];
    for (const [i, platformRole] of roles.entries()) {
      const user = await createTestUser({ email: `staff-${i}@example.com` });
      await adminDb.user.update({ where: { id: user.id }, data: { platformRole } });
      staffIds.push(user.id);
    }
    outsiderId = (await createTestUser({ email: 'outsider@example.com' })).id;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalTopic === undefined) delete process.env['ALARM_NOTIFICATION_TOPIC_ARN'];
    else process.env['ALARM_NOTIFICATION_TOPIC_ARN'] = originalTopic;
  });

  it('records a signed start as firing and notifies every staff member once, whatever their role', async () => {
    const res = await call(change('ALARM', '2026-12-16T20:03:15.000+0000'));

    expect(res.status).toBe(200);
    expect(res.json['result']).toMatchObject({
      outcome: 'recorded',
      recorded: { outcome: 'started' },
    });
    const [alarm] = await alarms();
    expect(alarm).toMatchObject({
      source: 'cloudwatch',
      alarmKey: 'cloudwatch:motir-codegraph-queue-depth',
      name: 'motir-codegraph-queue-depth',
      summary: 'Threshold Crossed at 2026-12-16T20:03:15.000+0000',
      endedAt: null,
      lastRemindedAt: null,
    });
    expect(alarm!.startedAt.toISOString()).toBe('2026-12-16T20:03:15.000Z');
    const rows = await notifications();
    expect(rows.map((r) => r.recipientUserId).sort()).toEqual([...staffIds].sort());
    expect(rows.every((r) => r.kind === 'started' && r.readAt === null)).toBe(true);
    expect(rows.some((r) => r.recipientUserId === outsiderId)).toBe(false);
  });

  it('refuses a message with a bad signature and records nothing', async () => {
    const res = await call(
      signed(
        {
          Type: 'Notification',
          TopicArn: ALARM_TOPIC,
          Message: JSON.stringify({ AlarmName: 'a', NewStateValue: 'ALARM' }),
        },
        { forge: true },
      ),
    );
    expect(res).toEqual({ status: 401, json: { code: 'ALARM_NOTIFICATION_INVALID_SIGNATURE' } });
    expect(await alarms()).toHaveLength(0);
    expect(await notifications()).toHaveLength(0);
  });

  it('refuses a signed message from another topic and records nothing', async () => {
    const other = signed({
      Type: 'Notification',
      TopicArn: 'arn:aws:sns:eu-west-1:123456789012:someone-elses-topic',
      Message: JSON.stringify({ AlarmName: 'a', NewStateValue: 'ALARM' }),
    });
    const res = await call(other);
    expect(res).toEqual({ status: 403, json: { code: 'ALARM_NOTIFICATION_TOPIC_NOT_ALLOWED' } });
    expect(await alarms()).toHaveLength(0);
  });

  it.each([
    ['unset', undefined],
    ['blank', '  '],
    ['not a topic ARN', 'motir-alarms'],
  ])('refuses every message when the topic is %s', async (_label, value) => {
    if (value === undefined) delete process.env['ALARM_NOTIFICATION_TOPIC_ARN'];
    else process.env['ALARM_NOTIFICATION_TOPIC_ARN'] = value;

    const res = await call(change('ALARM', '2026-12-16T20:03:15.000+0000'));

    expect(res).toEqual({ status: 500, json: { code: 'ALARM_NOTIFICATIONS_NOT_CONFIGURED' } });
    expect(await alarms()).toHaveLength(0);
    expect(await notifications()).toHaveLength(0);
  });

  it('answers 400 to a body that is not JSON', async () => {
    const res = await call('not json');
    expect(res).toEqual({ status: 400, json: { code: 'ALARM_NOTIFICATION_MALFORMED_BODY' } });
  });

  it('records one alarm and one notification per person for the same message delivered twice', async () => {
    const message = change('ALARM', '2026-12-16T20:03:15.000+0000');
    const first = await call(message);
    const second = await call(message);

    expect(first.json['result'].recorded.outcome).toBe('started');
    expect(second.json['result'].recorded.outcome).toBe('duplicate');
    expect(await alarms()).toHaveLength(1);
    expect(await notifications()).toHaveLength(staffIds.length);
  });

  it('survives the same message delivered at the same moment', async () => {
    const message = change('ALARM', '2026-12-16T20:03:15.000+0000');
    await Promise.all([call(message), call(message), call(message)]);
    expect(await alarms()).toHaveLength(1);
    expect(await notifications()).toHaveLength(staffIds.length);
  });

  it('ends the alarm, stamps the end time and notifies each person that it ended', async () => {
    await call(change('ALARM', '2026-12-16T20:03:15.000+0000'));
    await adminDb.platformAlarmNotification.updateMany({ data: { readAt: new Date() } });

    const res = await call(change('OK', '2026-12-17T01:00:00.000+0000'));

    expect(res.json['result'].recorded.outcome).toBe('ended');
    const [alarm] = await alarms();
    expect(alarm!.endedAt?.toISOString()).toBe('2026-12-17T01:00:00.000Z');
    const rows = await notifications();
    expect(rows).toHaveLength(staffIds.length);
    expect(rows.every((r) => r.kind === 'ended' && r.readAt === null)).toBe(true);
  });

  it('does not reopen an ended alarm for an older start that arrives late', async () => {
    await call(change('ALARM', '2026-12-16T20:03:15.000+0000'));
    await call(change('OK', '2026-12-17T01:00:00.000+0000'));

    const late = await call(change('ALARM', '2026-12-16T22:00:00.000+0000'));
    const lateAgain = await call(change('ALARM', '2026-12-16T20:03:15.000+0000'));

    expect(late.json['result'].recorded.outcome).toBe('stale');
    expect(lateAgain.json['result'].recorded.outcome).toBe('stale');
    const rows = await alarms();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.endedAt).not.toBeNull();
  });

  it('does not close a firing alarm for an older OK that arrives late', async () => {
    await call(change('ALARM', '2026-12-17T08:00:00.000+0000'));

    const late = await call(change('OK', '2026-12-17T07:00:00.000+0000'));

    expect(late.json['result'].recorded.outcome).toBe('stale');
    expect((await alarms())[0]!.endedAt).toBeNull();
  });

  it('records a later start as a second episode, keeping the first in the history', async () => {
    await call(change('ALARM', '2026-12-16T20:03:15.000+0000'));
    await call(change('OK', '2026-12-17T01:00:00.000+0000'));
    await call(change('ALARM', '2026-12-18T09:00:00.000+0000'));

    const rows = await alarms();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.endedAt).not.toBeNull();
    expect(rows[1]!.endedAt).toBeNull();
    // One entry per alarm and person: the first episode's, and the new one's.
    expect(await notifications()).toHaveLength(staffIds.length * 2);
  });

  it('ignores an OK for an alarm it never saw start, and an OK repeated', async () => {
    const unseen = await call(change('OK', '2026-12-17T01:00:00.000+0000'));
    expect(unseen.json['result'].recorded.outcome).toBe('unmatched');

    await call(change('ALARM', '2026-12-17T02:00:00.000+0000'));
    await call(change('OK', '2026-12-17T03:00:00.000+0000'));
    const repeated = await call(change('OK', '2026-12-17T03:00:00.000+0000'));
    expect(repeated.json['result'].recorded.outcome).toBe('duplicate');
  });

  it('ignores INSUFFICIENT_DATA, an unrelated notification and an unsubscribe notice', async () => {
    expect((await call(change('INSUFFICIENT_DATA', '2026-12-16T20:03:15.000+0000'))).json).toEqual({
      ok: true,
      result: { outcome: 'ignored' },
    });
    const unrelated = signed({ Type: 'Notification', TopicArn: ALARM_TOPIC, Message: 'hello' });
    expect((await call(unrelated)).json['result']).toEqual({ outcome: 'ignored' });
    const unsub = signed({
      Type: 'UnsubscribeConfirmation',
      TopicArn: ALARM_TOPIC,
      Message: 'bye',
    });
    expect((await call(unsub)).json['result']).toEqual({ outcome: 'ignored' });
    expect(await alarms()).toHaveLength(0);
  });

  /** SNS: the certificate URL serves the public key, our own ConfirmSubscription answers `status`. */
  function stubAlarmSnsFetch(confirmStatus: number) {
    const confirm =
      'https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=' +
      `${encodeURIComponent(ALARM_TOPIC)}&Token=token-1`;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === CERT_URL) return new Response(SIGNING_PUBLIC_PEM, { status: 200 });
      if (url === confirm) return new Response('<ok/>', { status: confirmStatus });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, confirm };
  }

  it('confirms a subscription to the alarm topic through our own host', async () => {
    const { fetchMock, confirm } = stubAlarmSnsFetch(200);

    const res = await call(
      signed({ Type: 'SubscriptionConfirmation', TopicArn: ALARM_TOPIC, Message: 'confirm me' }),
    );

    expect(res).toEqual({
      status: 200,
      json: { ok: true, result: { outcome: 'subscription_confirmed' } },
    });
    expect(fetchedUrls(fetchMock)).toContain(confirm);
  });

  it('answers 502 when SNS refuses the confirmation', async () => {
    stubAlarmSnsFetch(500);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await call(
      signed({ Type: 'SubscriptionConfirmation', TopicArn: ALARM_TOPIC, Message: 'confirm me' }),
    );

    expect(res).toEqual({
      status: 502,
      json: { code: 'ALARM_NOTIFICATION_SUBSCRIPTION_CONFIRM_FAILED' },
    });
  });
});
