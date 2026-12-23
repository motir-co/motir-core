import { readFileSync, writeFileSync } from 'node:fs';
import type { AppKeysControl, AppKeysJournalEntry } from '@/lib/test-app-keys-mock';

// THE SPEC'S OWN HALF of `lib/test-app-keys-mock.ts`'s two-file seam (Story
// MOTIR-8363 · MOTIR-13214): flip the control file's refuse-the-next-mint switch
// without disturbing the seam's ledger of minted keys, and read or reset the
// journal of what the server actually asked the gateway for. A TEST file, never
// reachable from `instrumentation.ts`, so it reads `node:fs` directly.

export class AppKeysSeamPathUnsetError extends Error {
  constructor(name: string) {
    super(`${name} is not set — is this the acceptance lane?`);
    this.name = 'AppKeysSeamPathUnsetError';
  }
}

function requiredPath(name: string): string {
  const path = process.env[name];
  if (!path) throw new AppKeysSeamPathUnsetError(name);
  return path;
}

const controlPath = () => requiredPath('MOTIR_APP_KEYS_CONTROL_PATH');
const journalPath = () => requiredPath('MOTIR_APP_KEYS_JOURNAL_PATH');

function readControl(): AppKeysControl {
  try {
    const parsed: unknown = JSON.parse(readFileSync(controlPath(), 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? (parsed as AppKeysControl) : {};
  } catch (err) {
    if (err instanceof AppKeysSeamPathUnsetError) throw err;
    return {};
  }
}

/** Make the next mint (and every one after) answer 409 `app_key_not_minted`. */
export function refuseAppKeyMint(): void {
  writeFileSync(controlPath(), JSON.stringify({ ...readControl(), refuseMint: true }));
}

/** Let mints succeed again; the minted ledger survives. */
export function clearAppKeyMintRefusal(): void {
  const { refuseMint: _refuseMint, ...rest } = readControl();
  writeFileSync(controlPath(), JSON.stringify(rest));
}

/** Truncate the journal — call once per test, before anything the test wants to see. */
export function resetAppKeysJournal(): void {
  writeFileSync(journalPath(), '');
}

/** Every request the mock has answered so far, oldest first. */
export function readAppKeysJournal(): AppKeysJournalEntry[] {
  let raw: string;
  try {
    raw = readFileSync(journalPath(), 'utf8');
  } catch (err) {
    if (err instanceof AppKeysSeamPathUnsetError) throw err;
    return [];
  }
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AppKeysJournalEntry);
}
