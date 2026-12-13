import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// MOTIR-12800 — the AWS deploy check's ECS Exec wrapper keeps its session alive.
//
// Session Manager ends an ECS Exec session after 20 minutes without CLIENT
// input; remote output does not reset the timer, and the step's process dies
// with the session. A function `destroy` waits out the release stack delete and
// then the Aurora delete, well past 20 silent minutes. On staging it was cut off
// after the release was deleted: the database was left behind and the usage was
// never printed. The operator doc's `check()` is the only wrapper operators run,
// so its keepalive is the fix, and this guard holds it there. It runs in the
// docs-guard lane, so a docs-only pull request still executes it.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC = 'docs/hosting/aws-deploy-check.md';
const doc = readFileSync(join(ROOT, DOC), 'utf8');

/** The body of the `check() { … }` shell function in the doc's fenced blocks. */
function checkFunction(markdown: string): string | null {
  const match = /^check\(\) \{\n([\s\S]*?)^\}$/m.exec(markdown);
  return match ? match[1] : null;
}

/** Session Manager's default idle timeout, in seconds. */
const IDLE_TIMEOUT_SECONDS = 20 * 60;

describe(`${DOC} — the check() wrapper survives a long step`, () => {
  const body = checkFunction(doc);

  it('defines check()', () => {
    expect(body, `${DOC} has no \`check() { … }\` block`).not.toBeNull();
  });

  it('runs the step through ECS Exec', () => {
    expect(body).toContain('aws ecs execute-command');
    expect(body).toContain('node /app/hosting/deploy-check.mjs');
  });

  it('feeds the session a keepalive from a process substitution, not a pipe', () => {
    // A pipe in front of the command would make `check` wait for the loop to
    // die on its next write after the step ends; a process substitution does not.
    const keepalive = /<\s*<\(while sleep (\d+); do printf '\\n'; done\)/.exec(body ?? '');
    expect(keepalive, 'check() lost its keepalive input').not.toBeNull();
    expect(body ?? '').not.toMatch(/done\)?\s*\|\s*aws ecs execute-command/);
    const interval = Number(keepalive?.[1]);
    expect(interval).toBeGreaterThan(0);
    expect(interval).toBeLessThan(IDLE_TIMEOUT_SECONDS);
  });

  it('says why, naming the 20-minute idle timeout', () => {
    expect(doc).toMatch(/20 minutes without client\s+input/);
  });
});
