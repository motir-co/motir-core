import { describe, expect, it } from 'vitest';
import { parseCloudwatchAlarmChange, parseStateChangeTime } from '@/lib/platformAlarms/cloudwatch';
import { capacityAlarmKey, cloudwatchAlarmKey } from '@/lib/platformAlarms/vocabulary';

// What a CloudWatch alarm state change says (MOTIR-13115), read off an SNS
// notification's `Message`. Pure: no database.

const SNS_AT = '2026-12-16T20:03:20.000Z';

function message(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    AlarmName: 'motir-codegraph-memory',
    NewStateValue: 'ALARM',
    NewStateReason: 'Threshold Crossed: 3 datapoints were greater than 90',
    StateChangeTime: '2026-12-16T20:03:15.123+0000',
    ...over,
  });
}

describe('parseStateChangeTime', () => {
  it('reads CloudWatch’s offset without a colon', () => {
    expect(parseStateChangeTime('2026-12-16T20:03:15.123+0000')?.toISOString()).toBe(
      '2026-12-16T20:03:15.123Z',
    );
  });

  it('keeps a real offset', () => {
    expect(parseStateChangeTime('2026-12-16T21:03:15.000+0100')?.toISOString()).toBe(
      '2026-12-16T20:03:15.000Z',
    );
  });

  it('answers null for text that is no date', () => {
    expect(parseStateChangeTime('yesterday')).toBeNull();
  });
});

describe('parseCloudwatchAlarmChange', () => {
  it('reads an alarm going on', () => {
    expect(parseCloudwatchAlarmChange(message(), SNS_AT)).toEqual({
      alarmKey: 'cloudwatch:motir-codegraph-memory',
      name: 'motir-codegraph-memory',
      summary: 'Threshold Crossed: 3 datapoints were greater than 90',
      state: 'on',
      at: new Date('2026-12-16T20:03:15.123Z'),
    });
  });

  it('reads an alarm returning to OK as off', () => {
    expect(parseCloudwatchAlarmChange(message({ NewStateValue: 'OK' }), SNS_AT)?.state).toBe('off');
  });

  it('falls back to the envelope time when the message carries none', () => {
    const change = parseCloudwatchAlarmChange(message({ StateChangeTime: undefined }), SNS_AT);
    expect(change?.at).toEqual(new Date(SNS_AT));
  });

  it('falls back to the description, then the name, for a summary', () => {
    expect(
      parseCloudwatchAlarmChange(
        message({ NewStateReason: undefined, AlarmDescription: 'queue is deep' }),
        SNS_AT,
      )?.summary,
    ).toBe('queue is deep');
    expect(
      parseCloudwatchAlarmChange(message({ NewStateReason: ' ', AlarmDescription: '' }), SNS_AT)
        ?.summary,
    ).toBe('motir-codegraph-memory');
  });

  it('cuts a long reason', () => {
    const change = parseCloudwatchAlarmChange(
      message({ NewStateReason: 'x'.repeat(5000) }),
      SNS_AT,
    );
    expect(change?.summary).toHaveLength(1000);
  });

  it.each([
    ['not JSON', 'plain text'],
    ['a JSON scalar', '42'],
    ['null', 'null'],
    ['no alarm name', message({ AlarmName: undefined })],
    ['an over-long alarm name', message({ AlarmName: 'a'.repeat(256) })],
    ['INSUFFICIENT_DATA', message({ NewStateValue: 'INSUFFICIENT_DATA' })],
    ['no state', message({ NewStateValue: undefined })],
    ['no usable time', message({ StateChangeTime: 'soon' })],
  ])('answers null for %s', (_label, body) => {
    expect(parseCloudwatchAlarmChange(body, 'also not a date')).toBeNull();
  });
});

describe('the alarm keys', () => {
  it('names a CloudWatch alarm and a capacity alert apart', () => {
    expect(cloudwatchAlarmKey('motir-web-cpu')).toBe('cloudwatch:motir-web-cpu');
    expect(capacityAlarmKey({ provider: 'qwen', model: 'm1', limitUnit: 'rpm' })).toBe(
      'capacity:qwen/m1/rpm',
    );
  });
});
