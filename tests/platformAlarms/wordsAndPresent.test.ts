import { describe, expect, it } from 'vitest';
import { durationParts, wordsFor } from '@/lib/platformAlarms/words';
import {
  alarmPageHref,
  CAPACITY_SCREEN_HREF,
  wordAlarm,
  wordDuration,
} from '@/lib/platformAlarms/present';

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;
const fmt = (n: number) => `#${n}`;

describe('wordsFor', () => {
  it('classifies a production alarm by service and kind', () => {
    expect(wordsFor({ source: 'cloudwatch', name: 'motir-web-memory' })).toEqual({
      type: 'known',
      service: 'web',
      kind: 'memory',
    });
    expect(wordsFor({ source: 'cloudwatch', name: 'motir-gateway-run-cpu' })).toMatchObject({
      service: 'gateway-run',
      kind: 'cpu',
    });
    expect(wordsFor({ source: 'cloudwatch', name: 'motir-codegraph-push-wait' })).toMatchObject({
      kind: 'push-wait',
    });
  });

  it('treats a service/kind pair outside the catalogue as unknown', () => {
    expect(wordsFor({ source: 'cloudwatch', name: 'motir-gateway-steal' }).type).toBe('unknown');
    expect(wordsFor({ source: 'cloudwatch', name: 'motir-web-graph-memory' }).type).toBe('unknown');
    expect(wordsFor({ source: 'cloudwatch', name: 'something else' }).type).toBe('unknown');
  });

  it('classifies a capacity alarm and refuses an unknown provider or unit', () => {
    expect(wordsFor({ source: 'capacity', name: 'Capacity qwen/qwen-max rpm' })).toEqual({
      type: 'capacity',
      provider: 'qwen',
      model: 'qwen-max',
      limitUnit: 'rpm',
    });
    expect(wordsFor({ source: 'capacity', name: 'Capacity nobody/m rpm' }).type).toBe('unknown');
    expect(wordsFor({ source: 'capacity', name: 'Capacity qwen/m bogus' }).type).toBe('unknown');
    expect(wordsFor({ source: 'capacity', name: 'nonsense' }).type).toBe('unknown');
  });
});

describe('durationParts', () => {
  it.each([
    [5 * 86_400_000 + 10 * 3_600_000 + 5, { unit: 'days', days: 5, hours: 10 }],
    [3_600_000 + 41 * 60_000, { unit: 'hours', hours: 1, minutes: 41 }],
    [41 * 60_000, { unit: 'minutes', minutes: 41 }],
    [59_999, { unit: 'short' }],
    [-5, { unit: 'short' }],
  ])('splits %d ms', (ms, expected) => {
    expect(durationParts(ms)).toEqual(expected);
  });
});

describe('wordAlarm', () => {
  it('words a known alarm with its service', () => {
    const w = wordAlarm({ source: 'cloudwatch', name: 'motir-relay-cpu', summary: 's' }, t, fmt);
    expect(w).toMatchObject({ unknown: false, capacityHref: null });
    expect(w.title).toContain('known.cpu.title');
    expect(w.title).toContain('service.relay');
    expect(w.meaning).toContain('known.cpu.meaning');
  });

  it('words a capacity alarm with the raised figures and links to the capacity screen', () => {
    const w = wordAlarm(
      { source: 'capacity', name: 'Capacity claude/opus rpm', summary: 'recorded' },
      t,
      fmt,
      {
        provider: 'claude',
        model: 'opus',
        limitUnit: 'rpm',
        observedValue: 90,
        limitValue: 100,
        alertSharePercent: 80,
      } as never,
    );
    expect(w.capacityHref).toBe(CAPACITY_SCREEN_HREF);
    expect(w.meaning).toContain('"percent":90');
    expect(w.meaning).toContain('"observed":"#90"');
  });

  it('falls back to the recorded summary, or a zero percent, without a raised alert', () => {
    const alarm = { source: 'capacity' as const, name: 'Capacity qwen/m tpd', summary: 'recorded' };
    expect(wordAlarm(alarm, t, fmt).meaning).toBe('recorded');
    const zero = wordAlarm(alarm, t, fmt, {
      observedValue: 1,
      limitValue: 0,
      alertSharePercent: 80,
    } as never);
    expect(zero.meaning).toContain('"percent":0');
  });

  it('shows an unknown alarm as production sent it', () => {
    expect(wordAlarm({ source: 'cloudwatch', name: 'odd-name', summary: 'x' }, t, fmt)).toEqual({
      title: 'odd-name',
      meaning: null,
      unknown: true,
      capacityHref: null,
    });
  });
});

describe('wordDuration and alarmPageHref', () => {
  it('picks the message for each unit', () => {
    expect(wordDuration(t, 2 * 86_400_000)).toMatch(/^duration:/);
    expect(wordDuration(t, 2 * 3_600_000)).toMatch(/^durationHours:/);
    expect(wordDuration(t, 5 * 60_000)).toMatch(/^durationMinutes:/);
    expect(wordDuration(t, 1)).toBe('durationShort');
  });

  it('encodes the alarm id', () => {
    expect(alarmPageHref('a b')).toBe('/admin/alarms?alarm=a%20b');
  });
});
