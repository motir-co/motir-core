// THE WAKE'S MEMORY EPOCH, for the acceptance lane only (MOTIR-12669).
//
// The wake service remembers a service it knows is awake (`KNOWN_AWAKE_MS`) and
// the hold remembers one that answered (`ANSWERED_MEMORY_MS`), each for a minute,
// in module state. A browser spec that puts a service back to sleep between two
// chapters needs the server to forget, and it cannot reach that state: each route
// bundle of the production build holds its own copy of both modules.
//
// So the lane's fake sleeping services (`lib/test-fake-sleeping-services.ts`)
// install a reader of the epoch its state file carries, on `globalThis` where
// every bundle sees it. Both modules read it at the start of each wake and drop
// their memory when it has moved since they last looked. Unset — every real
// deployment — the reader answers null, which never moves, so nothing is ever
// dropped and both modules behave exactly as they did.

const WAKE_MEMORY_EPOCH_KEY = Symbol.for('motir.serviceWake.e2eMemoryEpoch');
type WakeMemoryEpochHolder = { [WAKE_MEMORY_EPOCH_KEY]?: () => number };

/** Install (or with `null`, remove) the lane's epoch reader — tests and the lane only. */
export function setWakeMemoryEpochForTests(read: (() => number) | null): void {
  const holder = globalThis as WakeMemoryEpochHolder;
  if (read) holder[WAKE_MEMORY_EPOCH_KEY] = read;
  else delete holder[WAKE_MEMORY_EPOCH_KEY];
}

/** The lane's current epoch, or null outside the lane. */
export function wakeMemoryEpoch(): number | null {
  const read = (globalThis as WakeMemoryEpochHolder)[WAKE_MEMORY_EPOCH_KEY];
  return read ? read() : null;
}

/**
 * A tracker for one module's memory: `moved()` answers true once each time the
 * epoch differs from the one it last saw, so the caller drops its memory then.
 */
export function createEpochTracker(): { moved(): boolean } {
  let seen = wakeMemoryEpoch();
  return {
    moved() {
      const now = wakeMemoryEpoch();
      if (now === seen) return false;
      seen = now;
      return true;
    },
  };
}
