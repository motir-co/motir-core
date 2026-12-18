import { readFileSync, writeFileSync } from 'node:fs';
import type {
  SelfServeApiFixture,
  SelfServeApiJournalEntry,
  SelfServeOrgFixture,
} from '@/lib/test-selfserve-api-mock';

// THE SPEC'S OWN HALF of `lib/test-selfserve-api-mock.ts`'s two-file seam (Story
// MOTIR-12472 · MOTIR-12945): write the fixture the mock answers from (re-read on
// every request, so a rewrite changes the next answer), patch one org's entry, mark a
// purchase paid as the Stripe webhook would, and read or reset the journal of what the
// server actually asked for. A TEST file, never reachable from `instrumentation.ts`,
// so it reads `node:fs` directly — the NFT-tracing rule `lib/test-fixture-file.ts`
// documents is about production bundle tracing and does not reach here.

/** One micro-dollar is 1e-6 USD, so one cent is 10,000 of them. */
const MICRO_USD_PER_CENT = 10_000;

function requiredPath(name: string): string {
  const path = process.env[name];
  if (!path) throw new Error(`${name} is not set — is this the acceptance lane?`);
  return path;
}

const fixturePath = () => requiredPath('MOTIR_SELFSERVE_API_FIXTURE_PATH');
const journalPath = () => requiredPath('MOTIR_SELFSERVE_API_JOURNAL_PATH');

/** Overwrite the whole fixture. */
export function writeSelfServeApiFixture(fixture: SelfServeApiFixture): void {
  writeFileSync(fixturePath(), JSON.stringify(fixture));
}

/** The fixture as the mock last left it; the empty one before anything wrote it. */
export function readSelfServeApiFixture(): SelfServeApiFixture {
  const path = fixturePath();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SelfServeApiFixture>;
    return { ...parsed, orgs: parsed.orgs ?? {} };
  } catch {
    return { orgs: {} };
  }
}

/** Merge `patch` into one org's entry (creating it), leaving every other org alone. */
export function patchSelfServeApiOrg(
  coreOrganizationId: string,
  patch: Partial<SelfServeOrgFixture>,
): void {
  const fixture = readSelfServeApiFixture();
  fixture.orgs[coreOrganizationId] = { ...fixture.orgs[coreOrganizationId], ...patch };
  writeSelfServeApiFixture(fixture);
}

/**
 * Mark a purchase paid, as motir-ai does when Stripe's webhook lands: status
 * `paid`, a `paidAt` instant, and the org's balance up by `amountCents × 10,000`
 * micro-dollars — ONCE. A second call finds it paid and adds nothing.
 */
export function markSelfServePurchasePaid(coreOrganizationId: string, purchaseId: string): void {
  const fixture = readSelfServeApiFixture();
  const org = fixture.orgs[coreOrganizationId];
  const purchase = org?.purchases?.find((p) => p.id === purchaseId);
  if (!org || !purchase) {
    throw new Error(`org ${coreOrganizationId} has no purchase ${purchaseId} in the fixture`);
  }
  if (purchase.status === 'paid') return;
  purchase.status = 'paid';
  purchase.paidAt = new Date().toISOString();
  org.apiBalanceMicroUsd =
    (org.apiBalanceMicroUsd ?? 0) + purchase.amountCents * MICRO_USD_PER_CENT;
  writeSelfServeApiFixture(fixture);
}

/** Truncate the journal — call once per test, before anything the test wants to see. */
export function resetSelfServeApiJournal(): void {
  writeFileSync(journalPath(), '');
}

/** Every request the mock has answered so far, oldest first. */
export function readSelfServeApiJournal(): SelfServeApiJournalEntry[] {
  const path = journalPath();
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SelfServeApiJournalEntry);
}
