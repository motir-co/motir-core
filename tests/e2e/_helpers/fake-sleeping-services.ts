import {
  readFakeSleepingState,
  updateFakeSleepingState,
  type FakeSleepingService,
  type FakeSleepingState,
} from '@/lib/test-fake-sleeping-services';
import { removeFixtureFileSync } from '@/lib/test-fixture-file';
import type { WakeServiceName } from '@/lib/services/serviceWakeService';
import { FAKE_SLEEPING_STATE_PATH } from './fake-sleeping-const';

// THE SPEC'S HALF of the fake sleeping services (Story MOTIR-12567 · MOTIR-12669).
// The web server's seam (`lib/test-fake-sleeping-services.ts`) answers the wake's
// ECS calls and the hold's health probes from one state file; the spec writes its
// controls into that file from here and reads the fake's record back. It never
// calls into the server's memory: putting a service to sleep bumps the file's
// epoch, and every route bundle drops its minute of "known awake" and "answered"
// on its next wake.

const PATH = FAKE_SLEEPING_STATE_PATH;

/** Every service awake again, the record empty: the file is removed. */
export function resetSleepingServices(): void {
  removeFixtureFileSync(PATH);
}

/**
 * Put `service` to sleep at desired 0. Once raised, it answers after
 * `answersAfterMs`, or never while `neverAnswers` is on. Bumps the epoch, so the
 * server forgets having seen it awake.
 */
export function asleep(
  service: WakeServiceName,
  opts: { answersAfterMs?: number; neverAnswers?: boolean } = {},
): void {
  updateFakeSleepingState(PATH, (state) => {
    state.epoch += 1;
    state.services[service] = {
      desired: 0,
      answersAfterMs: opts.answersAfterMs ?? 0,
      neverAnswers: opts.neverAnswers ?? false,
      raisedAt: null,
      raises: 0,
      firstAnsweredAt: null,
    };
  });
}

/** Lift a never-answers switch: the service answers from now on, once raised. */
export function startsAnswering(service: WakeServiceName): void {
  updateFakeSleepingState(PATH, (state) => {
    const record = state.services[service];
    if (!record) return;
    record.neverAnswers = false;
    record.answersAfterMs = 0;
  });
}

/** The fake's record of `service`, or undefined when the spec never named it. */
export function sleepingRecord(service: WakeServiceName): FakeSleepingService | undefined {
  return readFakeSleepingState(PATH).services[service];
}

/** The whole state, for a failure message. */
export function sleepingState(): FakeSleepingState {
  return readFakeSleepingState(PATH);
}
