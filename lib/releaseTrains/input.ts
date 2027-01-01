import { ReleaseTrainCadence, ReleaseVersionScheme } from '@/generated/prisma/enums';
import type { CreateReleaseTrainInput, UpdateReleaseTrainInput } from '@/lib/dto/releaseTrains';
import {
  ReleaseTrainInvalidCadenceError,
  ReleaseTrainInvalidNameError,
  ReleaseTrainInvalidReleaseDateError,
  ReleaseTrainInvalidTimezoneError,
  ReleaseTrainInvalidVersionError,
  ReleaseTrainRepositoryRequiredError,
  ReleaseTrainUnknownRepositoryError,
} from './errors';
import { isDay, type ScheduleSpec } from './schedule';

// What a create or an edit may say (Story MOTIR-7138 · MOTIR-13852). The input comes off
// the wire unchecked, so every field is read as `unknown` and a wrong one is a typed
// refusal, never a raw error further down.

export const MAX_NAME_LENGTH = 100;
export const MAX_VERSION_LENGTH = 50;
/** The largest whole number the week column holds. */
const MAX_WEEKS = 2_147_483_647;

/** Everything a train stores that a person sets, checked. */
export interface TrainDraft extends ScheduleSpec {
  name: string;
  timezone: string;
}

/** Trimmed text that is not empty, not over `max` and storable (no NUL), or null. */
function textOf(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.includes('\u0000')) return null;
  const text = value.trim();
  return text !== '' && text.length <= max ? text : null;
}

/** A zone name `Intl` knows. An offset such as `+02:00` is one to some engines: refused. */
function isTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const isOneOf = <T extends string>(values: Record<string, T>, value: unknown): value is T =>
  typeof value === 'string' && Object.hasOwn(values, value);

function cadenceOf(input: UpdateReleaseTrainInput, stored: TrainDraft | null) {
  const cadence: unknown = input.cadence ?? stored?.cadence;
  if (!isOneOf(ReleaseTrainCadence, cadence)) throw new ReleaseTrainInvalidCadenceError();
  if (cadence !== 'every_n_weeks') {
    // A week count sent with another cadence contradicts it; one merely stored is dropped.
    if (input.cadenceWeeks != null) throw new ReleaseTrainInvalidCadenceError();
    return { cadence, cadenceWeeks: null };
  }
  const weeks: unknown =
    input.cadenceWeeks === undefined ? stored?.cadenceWeeks : input.cadenceWeeks;
  if (typeof weeks !== 'number' || !Number.isInteger(weeks) || weeks < 1 || weeks > MAX_WEEKS) {
    throw new ReleaseTrainInvalidCadenceError();
  }
  return { cadence, cadenceWeeks: weeks };
}

function versionOf(input: UpdateReleaseTrainInput, stored: TrainDraft | null) {
  const versionScheme: unknown = input.versionScheme ?? stored?.versionScheme ?? 'calendar';
  if (!isOneOf(ReleaseVersionScheme, versionScheme)) throw new ReleaseTrainInvalidVersionError();
  if (versionScheme === 'calendar') {
    if (input.version != null) throw new ReleaseTrainInvalidVersionError();
    return { versionScheme, version: null };
  }
  const version = textOf(
    input.version === undefined ? stored?.version : input.version,
    MAX_VERSION_LENGTH,
  );
  if (version === null) throw new ReleaseTrainInvalidVersionError();
  return { versionScheme, version };
}

/** The train the input describes, over what is stored: a field left out keeps its value. */
export function readTrainDraft(
  input: CreateReleaseTrainInput | UpdateReleaseTrainInput,
  stored: TrainDraft | null,
): TrainDraft {
  const name = textOf(input.name === undefined ? stored?.name : input.name, MAX_NAME_LENGTH);
  if (name === null) throw new ReleaseTrainInvalidNameError(MAX_NAME_LENGTH);
  const cadence = cadenceOf(input, stored);
  const day = input.nextReleaseDate === undefined ? stored?.nextReleaseDate : input.nextReleaseDate;
  if (!isDay(day)) throw new ReleaseTrainInvalidReleaseDateError();
  const timezone = input.timezone === undefined ? stored?.timezone : input.timezone;
  if (!isTimezone(timezone)) throw new ReleaseTrainInvalidTimezoneError();
  return { name, ...cadence, nextReleaseDate: day, timezone, ...versionOf(input, stored) };
}

/** The repositories a train names, each once. `own` is the project's repositories by id. */
export function readRepositories(
  repositoryIds: unknown,
  own: ReadonlyMap<string, { id: string; name: string }>,
): { id: string; name: string }[] {
  if (!Array.isArray(repositoryIds) || repositoryIds.length === 0) {
    throw new ReleaseTrainRepositoryRequiredError();
  }
  return [...new Set<unknown>(repositoryIds)].map((id) => {
    const repository = typeof id === 'string' ? own.get(id) : undefined;
    if (!repository) throw new ReleaseTrainUnknownRepositoryError(String(id));
    return repository;
  });
}
