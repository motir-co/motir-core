import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// motir-core's own CI uploads its precise index (MOTIR-12841). Workflow YAML is
// neither type-checked nor executed by any suite, so the shape of the caller job in
// `ci.yml` is pinned here by reading it: one leg per root the code graph plans for
// this repository, only on a push, the shared workflow called by path, the credential
// inherited, and the gate that waits for it.

const ci = parse(readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<
    string,
    {
      if?: string;
      uses?: string;
      needs?: string[];
      name?: string;
      permissions?: Record<string, string>;
      secrets?: string;
      strategy?: {
        'fail-fast'?: boolean;
        matrix: { include: { root: string; 'index-command': string }[] };
      };
      with?: Record<string, string>;
    }
  >;
};

const scip = ci.jobs['scip']!;
const legs = scip.strategy!.matrix.include;

describe('the SCIP upload caller job in ci.yml', () => {
  it('calls the shared upload workflow of this commit, inheriting the credential', () => {
    expect(scip.uses).toBe('./.github/workflows/scip-upload.yml');
    expect(scip.secrets).toBe('inherit');
    expect(scip.permissions).toEqual({ contents: 'read' });
  });

  it('runs on a push only, so a pull request or merge-queue entry never reaches it', () => {
    expect(scip.if).toContain("github.event_name == 'push'");
    expect(scip.if).not.toContain('pull_request');
    expect(ci.jobs['changes']).toBeDefined();
    expect(scip.needs).toBeUndefined();
  });

  it('uploads one SCIP file per root the code graph plans, each leg independent', () => {
    expect(legs.map((l) => l.root).sort()).toEqual([
      '.',
      'infra/hoster-host-agent',
      'tests/fixtures/hosting/aws-fixture-app',
    ]);
    expect(scip.strategy!['fail-fast']).toBe(false);
    expect(scip.with).toMatchObject({
      indexer: 'scip-typescript',
      root: '${{ matrix.root }}',
      'node-version': '22',
      'index-command': '${{ matrix.index-command }}',
    });
    expect(scip.name).toContain('${{ matrix.root }}');
  });

  it('writes index.scip with the indexer version the code graph pins, at every root', () => {
    for (const leg of legs) {
      expect(leg['index-command']).toContain('set -euo pipefail');
      expect(leg['index-command']).toContain('@sourcegraph/scip-typescript@0.6.2');
      expect(leg['index-command']).toMatch(/index\b.*--output index\.scip/);
    }
  });

  it('indexes the pnpm workspace root with the frozen lockfile and the generated Prisma client', () => {
    const root = legs.find((l) => l.root === '.')!['index-command'];
    expect(root).toContain('pnpm install --frozen-lockfile');
    expect(root).toContain('pnpm prisma generate');
    expect(root).toContain('--pnpm-workspaces');
  });

  it('indexes tests/ and scripts/ in a second program and joins it, so a CI upload drops nothing the worker indexes', () => {
    const root = legs.find((l) => l.root === '.')!['index-command'];
    expect(root).toContain('index scip-extra --output extra.scip');
    for (const glob of ['../tests/**/*.ts', '../scripts/**/*.ts', '../scripts/**/*.mjs']) {
      expect(root).toContain(`"${glob}"`);
    }
    expect(root.indexOf('--output index.scip')).toBeLessThan(root.indexOf('extra.scip'));
    expect(root).toContain('node scripts/scip-upload/append-scip.mjs index.scip extra.scip');
  });

  it('gives the plain JavaScript fixture a tsconfig that allows JavaScript', () => {
    const fixture = legs.find((l) => l.root === 'tests/fixtures/hosting/aws-fixture-app')!;
    expect(fixture['index-command']).toContain('"allowJs":true');
    expect(fixture['index-command']).toContain('npm install');
  });

  it('is waited for by the CI complete gate', () => {
    expect(ci.jobs['ci-complete']!.needs).toContain('scip');
  });
});
