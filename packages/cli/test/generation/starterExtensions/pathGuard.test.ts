import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseExtensionPoints } from '../../../src/generation/starterExtensions/extensionPoints.js';
import { compileGlob } from '../../../src/generation/starterExtensions/glob.js';
import { createPathGuard } from '../../../src/generation/starterExtensions/pathGuard.js';

const guardFor = (allowed: string[], offLimits: string[]) =>
  createPathGuard({ allowed, offLimits });

describe('compileGlob', () => {
  it('matches a literal entry only at that exact path', () => {
    const matches = compileGlob('prisma/schema/domain.prisma');
    expect(matches('prisma/schema/domain.prisma')).toBe(true);
    expect(matches('prisma/schema/domainXprisma')).toBe(false);
    expect(matches('x/prisma/schema/domain.prisma')).toBe(false);
  });

  it('lets ** span any depth under its prefix, and * stay inside one segment', () => {
    const deep = compileGlob('features/**');
    expect(deep('features/a.ts')).toBe(true);
    expect(deep('features/a/b/c/d.ts')).toBe(true);
    expect(deep('other/features/a.ts')).toBe(false);
    const single = compileGlob('app/api/*/route.ts');
    expect(single('app/api/notes/route.ts')).toBe(true);
    expect(single('app/api/notes/deep/route.ts')).toBe(false);
  });

  it('treats a **/ segment as zero or more directories', () => {
    const matches = compileGlob('src/**/index.ts');
    expect(matches('src/index.ts')).toBe(true);
    expect(matches('src/a/b/index.ts')).toBe(true);
    expect(matches('src/a/other.ts')).toBe(false);
  });

  it('matches parentheses and dots literally, never as a regex group or wildcard', () => {
    const matches = compileGlob('app/(authed)/(domain)/**');
    expect(matches('app/(authed)/(domain)/notes/page.tsx')).toBe(true);
    expect(matches('app/authed/domain/notes/page.tsx')).toBe(false);
    expect(compileGlob('messages/en.json')('messages/enXjson')).toBe(false);
    expect(compileGlob('a+b[1]{x}|y$^?.ts')('a+b[1]{x}|y$^?.ts')).toBe(true);
  });
});

describe('createPathGuard', () => {
  it('accepts allowed paths and exposes the allowed entries verbatim', () => {
    const guard = guardFor(
      ['prisma/migrations/**', 'app/(authed)/(domain)/**', 'x.ts'],
      ['lib/**'],
    );
    expect(
      guard.checkPaths([
        'prisma/migrations/20260101_add_note/migration.sql',
        'app/(authed)/(domain)/notes/page.tsx',
        'x.ts',
      ]),
    ).toEqual({ ok: true });
    expect(guard.allowedPaths).toEqual([
      'prisma/migrations/**',
      'app/(authed)/(domain)/**',
      'x.ts',
    ]);
  });

  it('does not let a caller mutate the guard through allowedPaths', () => {
    const allowed = ['features/**'];
    const guard = guardFor(allowed, ['lib/**']);
    allowed.push('anything/**');
    guard.allowedPaths.push('more/**');
    expect(guard.checkPaths(['anything/a.ts', 'more/a.ts'])).toEqual({
      ok: false,
      refusedPaths: ['anything/a.ts', 'more/a.ts'],
    });
  });

  it('refuses an off-limits tree nested inside an allowed one, while the rest passes', () => {
    const guard = guardFor(['features/**'], ['features/billing/**']);
    expect(guard.checkPaths(['features/billing/charge.ts'])).toEqual({
      ok: false,
      refusedPaths: ['features/billing/charge.ts'],
    });
    expect(guard.checkPaths(['features/notes/actions.ts'])).toEqual({ ok: true });
  });

  it('refuses a path that matches no allowed entry', () => {
    expect(guardFor(['features/**'], ['lib/**']).checkPaths(['README.md'])).toEqual({
      ok: false,
      refusedPaths: ['README.md'],
    });
  });

  it.each([
    ['empty', ''],
    ['absolute', '/features/a.ts'],
    ['traversal', 'features/../lib/auth/index.ts'],
    ['leading traversal', '../features/a.ts'],
    ['dot-dot after normalization', './features//../x.ts'],
  ])('refuses an unsafe path (%s) before matching', (_name, path) => {
    expect(guardFor(['**'], ['lib/**']).checkPaths([path])).toEqual({
      ok: false,
      refusedPaths: [path],
    });
  });

  it('normalizes a leading ./ and repeated slashes before matching', () => {
    const guard = guardFor(['features/**'], ['features/billing/**']);
    expect(guard.checkPaths(['./features//notes///a.ts'])).toEqual({ ok: true });
    expect(guard.checkPaths(['././features/billing/a.ts'])).toEqual({
      ok: false,
      refusedPaths: ['././features/billing/a.ts'],
    });
  });

  it('reports every refused path once, in first-seen input order', () => {
    const guard = guardFor(['features/**'], ['lib/**']);
    expect(
      guard.checkPaths([
        'lib/b.ts',
        'features/ok.ts',
        'a.ts',
        'lib/b.ts',
        'features/ok.ts',
        'a.ts',
      ]),
    ).toEqual({ ok: false, refusedPaths: ['lib/b.ts', 'a.ts'] });
    expect(guard.checkPaths([])).toEqual({ ok: true });
  });
});

describe('against the contract as the starter ships it', () => {
  // The starter's contract, copied as a fixture so the suite needs no network.
  const markdown = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'EXTENSION_POINTS.md'),
    'utf8',
  );
  const guard = createPathGuard(parseExtensionPoints(markdown));

  it.each([
    'lib/auth/session.ts',
    'app/(auth)/sign-in/page.tsx',
    'components/ui/button.tsx',
    'prisma/schema/base.prisma',
    'prisma/schema/billing.prisma',
    'proxy.ts',
    'lib/billing/stripe.ts',
  ])('refuses %s', (path) => {
    expect(guard.checkPaths([path])).toEqual({ ok: false, refusedPaths: [path] });
  });

  it.each([
    'prisma/schema/domain.prisma',
    'prisma/migrations/20260101000000_add_note/migration.sql',
    'app/(authed)/(domain)/notes/page.tsx',
    'app/api/domain/notes/route.ts',
    'features/notes/actions.ts',
    'messages/en.json',
    'messages/zh.json',
  ])('passes %s', (path) => {
    expect(guard.checkPaths([path])).toEqual({ ok: true });
  });
});
