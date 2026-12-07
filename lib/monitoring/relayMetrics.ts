import {
  EMF_INTERVAL_MS,
  emitEmfLine,
  readCloudWatchSettings,
  type CloudWatchSettings,
} from './cloudwatchMetrics';

// THE RELAY'S OPEN TERMINAL COUNT AS A CLOUDWATCH GAUGE (MOTIR-12617).
//
// One EMF line a minute, `OpenTerminalSessions` (Unit Count), on the
// `MONITORING_CLOUDWATCH_NAMESPACE` the other two publishers in this folder use.
// The relay's scaling (motir-infra) reads it: Average for scale-out, Maximum for
// its idle-to-0 alarm, where a missing series reads as NOT idle.
//
// THE VALUE is every connection the relay holds in its live map at the tick:
// terminal and chat channels alike, including one still dialling its machine
// (a connection enters the map before the dial and leaves it when it finishes).
// 0 when none is open — the gauge reads 0 while a task runs, never absent.
//
// NO DIMENSION. The line carries an empty dimension set, not the `Service`
// dimension the delay and watchdog series carry: the scaling reads ONE series
// across every running relay task, so a per-task or per-service key would split it.
//
// The count is a function argument, `readCount`, read live at each tick, so this
// module does not depend on the relay and its tests need neither a relay nor a
// database. The first line is written at the first tick, one interval after start.
//
// ⚠️ UNSET MEANS NOTHING: no timer, no line, `readCount` never called. One
// publisher per process, on `globalThis` (the MOTIR-7007 rule), as its siblings do.

export const OPEN_TERMINAL_SESSIONS_METRIC = 'OpenTerminalSessions';

const PUBLISHER_KEY = Symbol.for('motir.relayMetrics.publisher');

type Env = Readonly<Record<string, string | undefined>>;

export interface OpenTerminalSessionsPublisher {
  readonly settings: CloudWatchSettings;
  readonly timer: NodeJS.Timeout;
}

type Holder = { [PUBLISHER_KEY]?: OpenTerminalSessionsPublisher };

function readValidCount(readCount: () => number): number | null {
  let value: number;
  try {
    value = readCount();
  } catch {
    return null;
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function emitCount(namespace: string, readCount: () => number): void {
  const value = readValidCount(readCount);
  // A reader that failed, or answered something that is not a count, has no
  // reading for this tick; a made-up 0 would read as idle.
  if (value === null) return;
  emitEmfLine(namespace, {}, [{ name: OPEN_TERMINAL_SESSIONS_METRIC, unit: 'Count', value }]);
}

/**
 * Start publishing the relay's open connection count when
 * `MONITORING_CLOUDWATCH_NAMESPACE` is set. Returns the publisher, or null when
 * the namespace is unset or blank. A second call returns the first publisher.
 */
export function startOpenTerminalSessionsPublisher(
  readCount: () => number,
  env: Env = process.env,
): OpenTerminalSessionsPublisher | null {
  const holder = globalThis as Holder;
  const existing = holder[PUBLISHER_KEY];
  if (existing) return existing;
  const settings = readCloudWatchSettings(env);
  if (!settings) return null;

  const timer = setInterval(() => emitCount(settings.namespace, readCount), EMF_INTERVAL_MS);
  // Never keep a process alive for a measurement.
  timer.unref();
  const publisher: OpenTerminalSessionsPublisher = { settings, timer };
  holder[PUBLISHER_KEY] = publisher;
  return publisher;
}

/** Tests only: stop the publisher and forget it, so a later start builds a new one. */
export function stopOpenTerminalSessionsPublisherForTests(): void {
  const holder = globalThis as Holder;
  const publisher = holder[PUBLISHER_KEY];
  delete holder[PUBLISHER_KEY];
  if (publisher) clearInterval(publisher.timer);
}
