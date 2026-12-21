import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExtensionPointsError } from '../../../src/generation/starterExtensions/errors.js';
import {
  EXTENSION_POINTS_FILE,
  parseExtensionPoints,
  readExtensionPoints,
} from '../../../src/generation/starterExtensions/extensionPoints.js';

const fenced = (entries: string[]): string => ['```text', ...entries, '```'].join('\n');

function contract(allowed: string[], offLimits: string[]): string {
  return [
    '# Extension points',
    '',
    '## Allowed',
    '',
    'Domain code goes in these paths and nowhere else.',
    '',
    fenced(allowed),
    '',
    '- `features/**`: one folder per feature.',
    '',
    '## Off limits',
    '',
    fenced(offLimits),
    '',
    '## Changing domain models',
    '',
    '```sh',
    'pnpm prisma migrate dev --name <change>',
    '```',
  ].join('\n');
}

describe('parseExtensionPoints', () => {
  it('reads both blocks verbatim, in file order, with globs, metacharacters and the package entry', () => {
    const parsed = parseExtensionPoints(
      contract(
        ['prisma/schema/domain.prisma', 'app/(authed)/(domain)/**', 'features/**'],
        ['lib/auth/**', '@motir/design-system'],
      ),
    );
    expect(parsed.allowed).toEqual([
      'prisma/schema/domain.prisma',
      'app/(authed)/(domain)/**',
      'features/**',
    ]);
    expect(parsed.offLimits).toEqual(['lib/auth/**', '@motir/design-system']);
  });

  it('skips blank lines, trims entries and never reads the shell block under another heading', () => {
    const parsed = parseExtensionPoints(
      contract(['  features/**  ', '', 'a/b.ts'], ['', 'lib/x/**']),
    );
    expect(parsed.allowed).toEqual(['features/**', 'a/b.ts']);
    expect(parsed.offLimits).toEqual(['lib/x/**']);
    expect(JSON.stringify(parsed)).not.toContain('migrate dev');
  });

  it('matches the contract headings case-insensitively and tolerates CRLF', () => {
    const markdown = contract(['features/**'], ['lib/**'])
      .replace('## Allowed', '## ALLOWED')
      .replace('## Off limits', '## off LIMITS')
      .replace(/\n/g, '\r\n');
    expect(parseExtensionPoints(markdown)).toEqual({
      allowed: ['features/**'],
      offLimits: ['lib/**'],
    });
  });

  it('accepts a tilde fence and stops at the next heading of any level', () => {
    const markdown = [
      '## Allowed',
      '### Sub heading before the block',
      '~~~',
      'not-read/**',
      '~~~',
      '## Off limits',
      '~~~',
      'lib/**',
      '~~~',
    ].join('\n');
    // The sub heading ends the Allowed section before any fence opens.
    expect(() => parseExtensionPoints(markdown)).toThrowError(
      expect.objectContaining({ code: 'missing_allowed_block' }),
    );
  });

  it('returns the entries of a block that is never closed', () => {
    const markdown = [
      '## Allowed',
      '```',
      'features/**',
      '',
      '## Off limits',
      '```',
      'lib/**',
      '```',
    ].join('\n');
    expect(parseExtensionPoints(markdown).offLimits).toEqual(['lib/**']);
    expect(parseExtensionPoints(markdown).allowed).toEqual(['features/**', '## Off limits']);
  });

  it.each([
    ['absent', '# Extension points\n\n## Off limits\n\n```\nlib/**\n```\n'],
    ['empty', contract([], ['lib/**'])],
    ['blank-only', contract(['', '  '], ['lib/**'])],
  ])('raises missing_allowed_block when the Allowed block is %s', (_name, markdown) => {
    const run = () => parseExtensionPoints(markdown);
    expect(run).toThrow(ExtensionPointsError);
    expect(run).toThrowError(
      expect.objectContaining({ code: 'missing_allowed_block', target: 'Allowed' }),
    );
  });

  it.each([
    ['absent', '## Allowed\n\n```\nfeatures/**\n```\n'],
    ['empty', contract(['features/**'], [])],
  ])('raises missing_off_limits_block when the Off limits block is %s', (_name, markdown) => {
    expect(() => parseExtensionPoints(markdown)).toThrowError(
      expect.objectContaining({ code: 'missing_off_limits_block', target: 'Off limits' }),
    );
  });

  it('uses no fallback list: a single synthetic allowed entry parses to exactly that entry', () => {
    expect(parseExtensionPoints(contract(['only/this.ts'], ['lib/**'])).allowed).toEqual([
      'only/this.ts',
    ]);
  });
});

describe('readExtensionPoints', () => {
  const dirs: string[] = [];
  const copy = (markdown?: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'extension-points-'));
    dirs.push(dir);
    if (markdown !== undefined) writeFileSync(join(dir, EXTENSION_POINTS_FILE), markdown);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("returns each directory's own blocks, reading at call time with nothing cached", () => {
    const first = copy(contract(['one/**'], ['lib/**']));
    const second = copy(contract(['two/**'], ['lib/**']));
    expect(readExtensionPoints(first).allowed).toEqual(['one/**']);
    expect(readExtensionPoints(second).allowed).toEqual(['two/**']);
    writeFileSync(join(first, EXTENSION_POINTS_FILE), contract(['changed/**'], ['lib/**']));
    expect(readExtensionPoints(first).allowed).toEqual(['changed/**']);
  });

  it('raises extension_points_missing, with the cause, for a directory without the file', () => {
    const dir = copy();
    let thrown: unknown;
    try {
      readExtensionPoints(dir);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ExtensionPointsError);
    expect(thrown).toMatchObject({
      code: 'extension_points_missing',
      target: join(dir, EXTENSION_POINTS_FILE),
    });
    expect((thrown as ExtensionPointsError).cause).toBeInstanceOf(Error);
  });

  it('propagates a contract error from a file that exists but lacks a block', () => {
    expect(() => readExtensionPoints(copy('# nothing here'))).toThrowError(
      expect.objectContaining({ code: 'missing_allowed_block' }),
    );
  });
});
