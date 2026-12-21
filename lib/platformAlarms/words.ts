// Plain words for platform alarms (MOTIR-13116, design MOTIR-13114
// `platform-admin/design-notes.md` § AMENDMENT 2026-12-21 — Alarms).
//
// An alarm reaches Motir as a machine name (`motir-codegraph-push-wait`) and a
// reason. The console says what it MEANS. Plain words are a CATALOGUE keyed on
// the alarm's `<service>-<kind>`; a name the catalogue does not hold is shown as
// production sent it, and says so, rather than being dropped or guessed at.
//
// Pure and client-safe (no `server-only`): the alarms page (server) and the
// notification drawer (client) classify an alarm with the same function.

import { CAPACITY_LIMIT_UNITS, CAPACITY_PROVIDERS } from '@/lib/capacity/alertKeys';
import type { CapacityLimitUnit } from '@/lib/capacity/alertKeys';

/** The services the production alarms are built for (`docs/monitoring/aws-alarms.md`). */
const SERVICES = [
  'ai-conversation',
  'ai-planning',
  'gateway-run',
  'gateway',
  'codegraph',
  'worker',
  'relay',
  'web',
] as const;
export type AlarmService = (typeof SERVICES)[number];

/** The catalogue's kinds, as they appear in an alarm name. */
const KINDS = [
  'memory',
  'cpu',
  'steal',
  'event-loop-block',
  'graph-read-latency',
  'graph-memory',
  'push-wait',
] as const;
export type AlarmKind = (typeof KINDS)[number];

/** Which kinds each service carries. A pair outside it is not in the catalogue. */
const KINDS_BY_SERVICE: Record<AlarmService, readonly AlarmKind[]> = {
  web: ['memory', 'cpu', 'steal', 'event-loop-block'],
  worker: ['memory', 'cpu', 'steal', 'event-loop-block'],
  relay: ['memory', 'cpu', 'steal', 'event-loop-block'],
  'ai-conversation': ['memory', 'cpu'],
  'ai-planning': ['memory', 'cpu'],
  gateway: ['memory', 'cpu'],
  'gateway-run': ['memory', 'cpu'],
  codegraph: ['memory', 'cpu', 'graph-read-latency', 'graph-memory', 'push-wait'],
};

/** The catalogue entry's key in the message catalogue's `known.*` group. */
export const KIND_MESSAGE_KEY: Record<AlarmKind, string> = {
  memory: 'memory',
  cpu: 'cpu',
  steal: 'steal',
  'event-loop-block': 'eventLoopBlock',
  'graph-read-latency': 'graphReadLatency',
  'graph-memory': 'graphMemory',
  'push-wait': 'pushWait',
};

/** The service's key in the message catalogue's `service.*` group. */
export const SERVICE_MESSAGE_KEY: Record<AlarmService, string> = {
  web: 'web',
  worker: 'worker',
  relay: 'relay',
  'ai-conversation': 'aiConversation',
  'ai-planning': 'aiPlanning',
  gateway: 'gateway',
  'gateway-run': 'gatewayRun',
  codegraph: 'codegraph',
};

/** What an alarm is, as far as Motir has words for it. */
export type AlarmWords =
  | { type: 'known'; service: AlarmService; kind: AlarmKind }
  | { type: 'capacity'; provider: string; model: string; limitUnit: CapacityLimitUnit }
  | { type: 'unknown' };

/** The shape `wordsFor` reads: the part of an alarm DTO that names it. */
export interface AlarmNaming {
  source: 'cloudwatch' | 'capacity';
  name: string;
}

// `<namePrefix>-<service>-<kind>`: the prefix is one token (`motir` in production).
const CLOUDWATCH_NAME = new RegExp(`^[a-z0-9]+-(${SERVICES.join('|')})-(${KINDS.join('|')})$`);

/** The capacity alarm's name, as `capacityAlertEvaluationService` records it. */
const CAPACITY_NAME = /^Capacity (\S+?)\/(.+) (\S+)$/;

/** Classify an alarm by its source and name. Never throws: a stranger is `unknown`. */
export function wordsFor(alarm: AlarmNaming): AlarmWords {
  if (alarm.source === 'capacity') {
    const match = CAPACITY_NAME.exec(alarm.name);
    const unit = match?.[3];
    const provider = match?.[1];
    if (
      match &&
      provider &&
      unit &&
      (CAPACITY_PROVIDERS as readonly string[]).includes(provider) &&
      (CAPACITY_LIMIT_UNITS as readonly string[]).includes(unit)
    ) {
      return {
        type: 'capacity',
        provider,
        model: match[2] ?? '',
        limitUnit: unit as CapacityLimitUnit,
      };
    }
    return { type: 'unknown' };
  }
  const match = CLOUDWATCH_NAME.exec(alarm.name);
  if (!match) return { type: 'unknown' };
  const service = match[1] as AlarmService;
  const kind = match[2] as AlarmKind;
  return KINDS_BY_SERVICE[service].includes(kind)
    ? { type: 'known', service, kind }
    : { type: 'unknown' };
}

/** A duration split into its two largest units, for the message that words it. */
export type DurationParts =
  | { unit: 'days'; days: number; hours: number }
  | { unit: 'hours'; hours: number; minutes: number }
  | { unit: 'minutes'; minutes: number }
  | { unit: 'short' };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Split a length of time into its two largest units (*5 days 10 h*, *41 min*). */
export function durationParts(ms: number): DurationParts {
  const total = Math.max(0, Math.floor(ms));
  if (total >= DAY_MS) {
    return {
      unit: 'days',
      days: Math.floor(total / DAY_MS),
      hours: Math.floor((total % DAY_MS) / HOUR_MS),
    };
  }
  if (total >= HOUR_MS) {
    return {
      unit: 'hours',
      hours: Math.floor(total / HOUR_MS),
      minutes: Math.floor((total % HOUR_MS) / MINUTE_MS),
    };
  }
  if (total >= MINUTE_MS) return { unit: 'minutes', minutes: Math.floor(total / MINUTE_MS) };
  return { unit: 'short' };
}
