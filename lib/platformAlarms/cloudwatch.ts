import { cloudwatchAlarmKey } from './vocabulary';

// What a CloudWatch alarm state-change message says (MOTIR-13115). CloudWatch
// publishes one JSON document per state change to the alarm's SNS topic, and SNS
// carries it as the `Message` STRING of its envelope. Only the fields below are
// read; everything else in it is ignored.
//
// Reference: AWS CloudWatch User Guide, "Using Amazon CloudWatch alarms" →
// the alarm notification's JSON (`AlarmName`, `NewStateValue`, `NewStateReason`,
// `StateChangeTime`).

/** The longest alarm name CloudWatch allows is 255 characters. */
const MAX_NAME_LENGTH = 255;
/** A state reason can run long; the record keeps what a person can read. */
const MAX_SUMMARY_LENGTH = 1_000;

/** One alarm turning on or off, as the services record it. */
export interface CloudwatchAlarmChange {
  alarmKey: string;
  name: string;
  summary: string;
  /** `on` for ALARM, `off` for OK. */
  state: 'on' | 'off';
  /** When CloudWatch changed the alarm's state — not when the message arrived. */
  at: Date;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * CloudWatch writes `2026-12-16T20:03:15.123+0000`. ECMAScript's date parser
 * reads the offset only with its colon in a strict engine, so it is inserted
 * first. `null` when the text is no date.
 */
export function parseStateChangeTime(text: string): Date | null {
  const withColon = text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const at = new Date(withColon);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * Read an SNS notification's `Message` as an alarm state change, or `null` when
 * it is not one — not JSON, no alarm name, or a state that is neither on nor off
 * (`INSUFFICIENT_DATA` is neither, so it changes nothing). `snsTimestamp` is the
 * envelope's, the fallback when the message carries no state-change time.
 */
export function parseCloudwatchAlarmChange(
  message: string,
  snsTimestamp: string,
): CloudwatchAlarmChange | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const fields = parsed as Record<string, unknown>;

  const name = nonEmptyString(fields['AlarmName']);
  if (name === null || name.length > MAX_NAME_LENGTH) return null;

  const stateValue = fields['NewStateValue'];
  const state = stateValue === 'ALARM' ? 'on' : stateValue === 'OK' ? 'off' : null;
  if (state === null) return null;

  const changeTime = nonEmptyString(fields['StateChangeTime']);
  const at = parseStateChangeTime(changeTime ?? snsTimestamp) ?? parseStateChangeTime(snsTimestamp);
  if (at === null) return null;

  const summary =
    nonEmptyString(fields['NewStateReason']) ?? nonEmptyString(fields['AlarmDescription']) ?? name;
  return {
    alarmKey: cloudwatchAlarmKey(name),
    name,
    summary: summary.slice(0, MAX_SUMMARY_LENGTH),
    state,
    at,
  };
}
