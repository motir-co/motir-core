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
        matrix: { root: string[] };
      };
      with?: Record<string, string>;
    }
  >;
};

const scip = ci.jobs['scip']!;
const roots = scip.strategy!.matrix.root;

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
    expect([...roots].sort()).toEqual([
      '.',
      'infra/hoster-host-agent',
      'tests/fixtures/hosting/aws-fixture-app',
    ]);
    expect(scip.strategy!['fail-fast']).toBe(false);
    expect(scip.with).toMatchObject({
      indexer: 'scip-typescript',
      root: '${{ matrix.root }}',
    });
    expect(scip.name).toContain('${{ matrix.root }}');
  });

  it('passes only the indexer and the root: the code graph’s own install, build and emit build every index (MOTIR-12850)', () => {
    expect(Object.keys(scip.with!).sort()).toEqual(['indexer', 'root']);
    expect(Object.keys(scip.strategy!.matrix)).toEqual(['root']);
  });

  it('is waited for by the CI complete gate', () => {
    expect(ci.jobs['ci-complete']!.needs).toContain('scip');
  });
});
