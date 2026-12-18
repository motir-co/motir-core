import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// THE BOUNDARY OF THE SELF-SERVE KEY SECRET (MOTIR-12937): `MOTIR_SELFSERVE_KEY_MINT_SECRET`
// is read in exactly one server-only module — the self-serve key client — and no client
// component names it. It mirrors tests/gateway/appKeyClientBoundary.test.ts for
// the run-key and app-key secrets, which stay unchanged.

const ROOT = join(__dirname, '..', '..');
const SCANNED = ['lib', 'app', 'components', 'packages'];
const SKIP = new Set(['node_modules', 'dist', '.next', 'generated']);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

const files = SCANNED.flatMap((dir) => sourceFiles(join(ROOT, dir))).map((full) => ({
  path: relative(ROOT, full),
  text: readFileSync(full, 'utf8'),
}));

describe('the self-serve key mint secret stays on the server', () => {
  it('is read in exactly one server-only module', () => {
    const readers = files
      .filter(({ text }) => /['"]MOTIR_SELFSERVE_KEY_MINT_SECRET['"]/.test(text))
      .map(({ path }) => path);
    expect(readers).toEqual(['lib/gateway/selfServeKeyClient.ts']);
    const client = files.find(({ path }) => path === 'lib/gateway/selfServeKeyClient.ts');
    expect(client?.text.startsWith("import 'server-only';")).toBe(true);
  });

  it('is named by no client component', () => {
    const clientComponents = files
      .filter(({ text }) => /^['"]use client['"]/m.test(text))
      .filter(({ text }) => text.includes('MOTIR_SELFSERVE_KEY_MINT_SECRET'))
      .map(({ path }) => path);
    expect(clientComponents).toEqual([]);
  });
});
