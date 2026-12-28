import { readFileSync, writeFileSync } from 'node:fs';
import type {
  AppKeyRunDebitRow,
  AppKeyUsageRow,
  AppKeysControl,
  AppKeysJournalEntry,
} from '@/lib/test-app-keys-mock';
import { replaceFixtureFileSync } from '@/lib/test-fixture-file';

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

/**
 * Replace the control file whole. The server re-reads it every 50ms while it holds an answer
 * open, and a file caught half-written reads as "nothing declared": the hold ends early and
 * the page shows zeros.
 */
function writeControl(control: AppKeysControl): void {
  replaceFixtureFileSync(controlPath(), JSON.stringify(control));
}

/** Make the next mint (and every one after) answer 409 `app_key_not_minted`. */
export function refuseAppKeyMint(): void {
  writeControl({ ...readControl(), refuseMint: true });
}

/** Let mints succeed again; the minted ledger survives. */
export function clearAppKeyMintRefusal(): void {
  const { refuseMint: _refuseMint, ...rest } = readControl();
  writeControl(rest);
}

// ── The usage read (Story MOTIR-13134 · MOTIR-13456) ────────────────────────
// What the gateway has recorded for one key, by the key reference a build record stores.
// Each helper rewrites that key's row alone, so the mint ledger and the other keys stand.

function writeUsage(keyId: number, change: (row: AppKeyUsageRow | undefined) => AppKeyUsageRow) {
  const control = readControl();
  const usage = { ...(control.usage ?? {}) };
  usage[String(keyId)] = change(usage[String(keyId)]);
  writeControl({ ...control, usage });
}

const NO_FIGURES = { usedQuota: 0, remainingQuota: 0 };

/**
 * Set the debit and the remainder the usage read answers for `keyId`, in quota units.
 * `unlimitedQuota: true` makes it a key with no ceiling; left out, the key has one.
 */
export function setAppKeyUsage(
  keyId: number,
  figures: { usedQuota: number; remainingQuota: number; unlimitedQuota?: boolean },
): void {
  writeUsage(keyId, (row) => ({ ...row, unlimitedQuota: false, ...figures }));
}

/** Hold `keyId`'s usage answer open: a read made from now on waits for the release. */
export function holdAppKeyUsage(keyId: number): void {
  writeUsage(keyId, (row) => ({ ...NO_FIGURES, ...row, hold: true }));
}

/** Let a held usage answer through; it answers the figures stored now. */
export function releaseAppKeyUsage(keyId: number): void {
  writeUsage(keyId, (row) => ({ ...NO_FIGURES, ...row, hold: false }));
}

/** Make `keyId`'s usage read fail the way the gateway's own failed read does. */
export function refuseAppKeyUsage(keyId: number): void {
  writeUsage(keyId, (row) => ({ ...NO_FIGURES, ...row, refuse: true }));
}

/** Let `keyId`'s usage read answer its figures again. */
export function clearAppKeyUsageRefusal(keyId: number): void {
  writeUsage(keyId, (row) => ({ ...NO_FIGURES, ...row, refuse: false }));
}

/** Forget every key's usage figures and switches; the minted ledger survives. */
export function resetAppKeyUsage(): void {
  const { usage: _usage, ...rest } = readControl();
  writeControl(rest);
}

// ── The run debit read (Story MOTIR-8367 · MOTIR-13655) ─────────────────────
// What the gateway debited from one key over the run it is asked about. Its rows are not
// the usage rows, so a run's figure and the key's lifetime figures are set apart.

function writeRunDebit(keyId: number, change: Partial<AppKeyRunDebitRow>) {
  const control = readControl();
  const debits = { ...(control.debits ?? {}) };
  debits[String(keyId)] = { debitedQuota: 0, ...debits[String(keyId)], ...change };
  writeControl({ ...control, debits });
}

/** Set the debit the run read answers for `keyId`, in quota units. */
export function setAppKeyRunDebit(keyId: number, debitedQuota: number): void {
  writeRunDebit(keyId, { debitedQuota });
}

/** Hold `keyId`'s run debit answer open: a read made from now on waits for the release. */
export function holdAppKeyRunDebit(keyId: number): void {
  writeRunDebit(keyId, { hold: true });
}

/** Let a held run debit answer through; it answers the figure stored now. */
export function releaseAppKeyRunDebit(keyId: number): void {
  writeRunDebit(keyId, { hold: false });
}

/** Make `keyId`'s run debit read fail the way the gateway's own failed read does. */
export function refuseAppKeyRunDebit(keyId: number): void {
  writeRunDebit(keyId, { refuse: true });
}

/** Let `keyId`'s run debit read answer its figure again. */
export function clearAppKeyRunDebitRefusal(keyId: number): void {
  writeRunDebit(keyId, { refuse: false });
}

/** Forget one key's run debit and switches, or every key's when none is named. */
export function resetAppKeyRunDebit(keyId?: number): void {
  const { debits, ...rest } = readControl();
  const kept = { ...(keyId === undefined ? {} : debits) };
  if (keyId !== undefined) delete kept[String(keyId)];
  writeControl({ ...rest, debits: kept });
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
