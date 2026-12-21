import { describe, expect, it } from 'vitest';
import type { PlatformAlarm } from '@/generated/prisma/client';
import {
  presentAlarms,
  toPlatformAlarmDTO,
  toPlatformAlarmNotificationDTO,
  toPlatformAlarmNotificationWireDTO,
  toCapacityRaisedAlertWireDTO,
} from '@/lib/mappers/platformAlarmMappers';

// The alarm DTO mappers (MOTIR-13115): a row this build does not know is dropped,
// never guessed at. Pure: no database.

const at = new Date('2026-12-16T20:00:00.000Z');
const alarm = (over: Partial<PlatformAlarm> = {}): PlatformAlarm => ({
  id: 'a1',
  source: 'cloudwatch',
  alarmKey: 'cloudwatch:x',
  name: 'x',
  summary: 's',
  startedAt: at,
  endedAt: null,
  lastRemindedAt: null,
  createdAt: at,
  ...over,
});

describe('toPlatformAlarmDTO', () => {
  it('copies the fields a screen shows and none of the key or bookkeeping', () => {
    expect(toPlatformAlarmDTO(alarm())).toEqual({
      id: 'a1',
      source: 'cloudwatch',
      name: 'x',
      summary: 's',
      startedAt: at,
      endedAt: null,
      lastRemindedAt: null,
    });
  });

  it('drops a row of an unknown source', () => {
    expect(toPlatformAlarmDTO(alarm({ source: 'pagerduty' }))).toBeNull();
    expect(presentAlarms([alarm(), alarm({ id: 'a2', source: 'nope' })])).toHaveLength(1);
  });
});

describe('toPlatformAlarmNotificationDTO', () => {
  const row = (kind: string, source = 'cloudwatch') => ({
    id: 'n1',
    alarmId: 'a1',
    recipientUserId: 'u1',
    kind,
    notifiedAt: at,
    readAt: null,
    alarm: alarm({ source }),
  });

  it('maps a known notification with its alarm', () => {
    expect(toPlatformAlarmNotificationDTO(row('still_on'))).toMatchObject({
      id: 'n1',
      kind: 'still_on',
      readAt: null,
      alarm: { id: 'a1' },
    });
  });

  it('drops an unknown kind or an unknown alarm source', () => {
    expect(toPlatformAlarmNotificationDTO(row('shouted'))).toBeNull();
    expect(toPlatformAlarmNotificationDTO(row('started', 'nope'))).toBeNull();
  });
});

describe('the wire mappers', () => {
  it('turns every date into an ISO string for a client component', () => {
    const dto = toPlatformAlarmNotificationDTO({
      id: 'n1',
      alarmId: 'a1',
      recipientUserId: 'u1',
      kind: 'ended',
      notifiedAt: at,
      readAt: null,
      alarm: alarm(),
    });
    const wire = toPlatformAlarmNotificationWireDTO(dto!);
    expect(wire.notifiedAt).toBe(dto!.notifiedAt.toISOString());
    expect(wire.readAt).toBeNull();
    expect(wire.alarm.startedAt).toBe(dto!.alarm.startedAt.toISOString());
    const read = toPlatformAlarmNotificationWireDTO({ ...dto!, readAt: at });
    expect(read.readAt).toBe(at.toISOString());
  });

  it('serialises a raised capacity alert’s time', () => {
    const wire = toCapacityRaisedAlertWireDTO({ raisedAt: at } as never);
    expect(wire.raisedAt).toBe(at.toISOString());
  });
});
