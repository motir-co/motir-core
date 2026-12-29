import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomainDesignError } from '../../src/generation/domainDesignErrors.js';
import { GenerationRulesRefusalError } from '../../src/generation/errors.js';
import type { GeneratorInputs } from '../../src/generation/generatorInputs.js';
import type { GeneratorReporter } from '../../src/generation/generatorReporter.js';
import {
  cloneRepository,
  EXIT_FAILED,
  EXIT_OK,
  failureReason,
  runGeneratorJob,
  type GeneratorDeps,
} from '../../src/generation/runGeneratorJob.js';
import { GenerationWriteError } from '../../src/generation/write/errors.js';

const inputs: GeneratorInputs = {
  idea: 'a loan tracker',
  useCase: 'internal_tool',
  repository: 'acme/app',
  reportUrl: 'https://app.test/report',
  reportToken: 'ws.secret',
  repoToken: 'tok',
  gatewayBaseUrl: 'https://gw.test',
  gatewayToken: 'gwtok',
};
const plan = { hasMultipleDestinations: true, entities: [], screens: [], actions: [] };
const rules = {
  hostingUseCase: 'internal_tool',
  packs: [{ text: 'p' }],
  pathGuard: {},
  instructions: 'a loan tracker',
};
const entities = [{ id: 'entity-loan', name: 'Loan', filePath: 'features/loan.ts' }];
const screens = [{ id: 'screen-list', name: 'List', filePath: 'app/list.tsx' }];

const workspaces: string[] = [];
afterEach(() => {
  while (workspaces.length) rmSync(workspaces.pop()!, { recursive: true, force: true });
});

function harness(
  overrides: Partial<GeneratorDeps> = {},
  answers: { stage?: boolean; result?: boolean } = {},
) {
  const calls: string[] = [];
  const posted: unknown[] = [];
  const answer = (ok: boolean) => ({ ok, status: ok ? 200 : 500, detail: ok ? '' : 'refused' });
  const reporter: GeneratorReporter = {
    postStage: vi.fn(async (stage) => {
      calls.push(`stage:${stage}`);
      posted.push({ kind: 'stage', stage });
      return { ...answer(answers.stage ?? true), control: 'continue' as const, snapshot: null };
    }),
    postRefusedPaths: vi.fn(async (paths) => {
      calls.push('refused');
      posted.push({ kind: 'refused_paths', paths });
      return answer(answers.result ?? true);
    }),
    postResult: vi.fn(async (result) => {
      calls.push(`result:${result.outcome}`);
      posted.push({ kind: 'result', ...result });
      return answer(answers.result ?? true);
    }),
  };
  const workspace = mkdtempSync(join(tmpdir(), 'rgj-'));
  workspaces.push(workspace);
  const logs: string[] = [];
  const deps: GeneratorDeps = {
    inputs,
    reporter,
    workspace,
    clone: vi.fn((repository: string, directory: string) => {
      calls.push(`clone:${repository}`);
      void directory;
    }),
    loadRules: vi.fn(async () => {
      calls.push('rules');
      return rules as never;
    }),
    design: vi.fn(async () => {
      calls.push('design');
      return { outcome: 'designed', plan } as never;
    }),
    write: vi.fn(async () => {
      calls.push('write');
      return { outcome: 'written', entities, screens, commitSha: 'abc123' } as never;
    }),
    log: (line) => logs.push(line),
    ...overrides,
  };
  return { deps, calls, posted, logs, workspace };
}

describe('a generator run that succeeds', () => {
  it('runs the steps in order, announces each stage before its step, and posts one succeeded result', async () => {
    const h = harness();
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_OK);
    expect(h.calls).toEqual([
      'clone:acme/app',
      'rules',
      'stage:designing_domain',
      'design',
      'stage:writing_schema',
      'write',
      'stage:writing_screens',
      'result:succeeded',
    ]);
    expect(h.posted.at(-1)).toEqual({
      kind: 'result',
      outcome: 'succeeded',
      useCase: 'internal_tool',
      commitSha: 'abc123',
      entities,
      screens,
      hasMultipleDestinations: true,
    });
  });

  it('clones into the workspace under the repository name and hands that directory to the rules and the write step', async () => {
    const h = harness();
    await runGeneratorJob(h.deps);
    const directory = join(h.workspace, 'app');
    expect(h.deps.clone).toHaveBeenCalledWith('acme/app', directory);
    expect(h.deps.loadRules).toHaveBeenCalledWith({
      hostingUseCase: 'internal_tool',
      repositoryDir: directory,
      instructions: 'a loan tracker',
    });
    expect(h.deps.write).toHaveBeenCalledWith({
      repositoryDir: directory,
      domainPlan: plan,
      rules,
      gateway: { baseUrl: 'https://gw.test', token: 'gwtok' },
    });
    expect(h.deps.design).toHaveBeenCalledWith({
      idea: 'a loan tracker',
      hostingUseCase: 'internal_tool',
      packs: rules.packs,
      gatewayBaseUrl: 'https://gw.test',
      gatewayToken: 'gwtok',
    });
  });

  it('keeps going when a stage report is refused, and says so in the log', async () => {
    const h = harness({}, { stage: false });
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_OK);
    expect(h.logs).toHaveLength(3);
    expect(h.logs[0]).toContain('designing_domain');
    expect(h.calls.at(-1)).toBe('result:succeeded');
  });

  it('works without a log sink', async () => {
    const h = harness({ log: undefined }, { stage: false });
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_OK);
  });
});

describe('a no-credit outcome', () => {
  it('from the design step posts no_credit and never calls the write step', async () => {
    const h = harness({
      design: vi.fn(async () => ({ outcome: 'no_credit', reason: 'credits spent' }) as never),
    });
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.deps.write).not.toHaveBeenCalled();
    expect(h.calls.filter((c) => c.startsWith('result'))).toEqual(['result:no_credit']);
    expect(h.posted.at(-1)).toMatchObject({ outcome: 'no_credit', reason: 'credits spent' });
  });

  it('from the write step posts no_credit and no success', async () => {
    const h = harness({
      write: vi.fn(async () => ({ outcome: 'no_credit', reason: 'spent mid-write' }) as never),
    });
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.calls).not.toContain('stage:writing_screens');
    expect(h.calls.filter((c) => c.startsWith('result'))).toEqual(['result:no_credit']);
  });
});

describe('refused paths', () => {
  it('posts exactly the guard list, no result, and exits non-zero', async () => {
    const paths = ['z/b.ts', 'a/c.ts', 'a/c.ts'];
    const h = harness({
      write: vi.fn(async () => ({ outcome: 'refused', refusedPaths: paths }) as never),
    });
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.posted.at(-1)).toEqual({ kind: 'refused_paths', paths });
    expect(h.calls.filter((c) => c.startsWith('result'))).toEqual([]);
    expect(h.calls).not.toContain('stage:writing_screens');
  });
});

describe('every other failure posts one failed result with its own reason', () => {
  it.each([
    [
      'the rules refuse the use case',
      {
        loadRules: vi.fn(async () => {
          throw new GenerationRulesRefusalError('no_use_case', 'No hosting use case.');
        }),
      },
      'No hosting use case.',
      ['clone:acme/app'],
    ],
    [
      'the clone fails',
      {
        clone: vi.fn(() => {
          throw new GenerationWriteError('repository_unreadable', 'Cannot clone.');
        }),
      },
      'Cannot clone.',
      [],
    ],
    [
      'the design reply is invalid',
      {
        design: vi.fn(async () => {
          throw new DomainDesignError('invalid_reply', 'The reply was not a plan.');
        }),
      },
      'The reply was not a plan.',
      ['clone:acme/app', 'rules', 'stage:designing_domain'],
    ],
    [
      'the push is rejected',
      {
        write: vi.fn(async () => {
          throw new GenerationWriteError('push_failed', 'Push rejected.');
        }),
      },
      'Push rejected.',
      ['clone:acme/app', 'rules', 'stage:designing_domain', 'design', 'stage:writing_schema'],
    ],
    [
      'something unexpected throws',
      {
        design: vi.fn(async () => {
          throw new Error('boom');
        }),
      },
      'boom',
      ['clone:acme/app', 'rules', 'stage:designing_domain'],
    ],
  ] as const)('%s', async (_name, overrides, reason, before) => {
    const h = harness(overrides as Partial<GeneratorDeps>);
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.calls).toEqual([...before, 'result:failed']);
    expect(h.calls.filter((c) => c.startsWith('result'))).toEqual(['result:failed']);
    expect(h.posted.at(-1)).toEqual({ kind: 'result', outcome: 'failed', reason });
  });

  it('never puts a credential in the failed reason it posts', async () => {
    const h = harness({
      design: vi.fn(async () => {
        throw new Error('bad gateway');
      }),
    });
    await runGeneratorJob(h.deps);
    expect(JSON.stringify(h.posted)).not.toContain('gwtok');
    expect(JSON.stringify(h.posted)).not.toContain('"tok"');
  });
});

describe('the result report is the last word', () => {
  it('exits non-zero when the succeeded result is refused', async () => {
    const h = harness({}, { result: false });
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.logs.at(-1)).toContain('result report not accepted');
  });

  it('exits non-zero when a refused result is itself refused', async () => {
    const h = harness(
      {
        design: vi.fn(async () => {
          throw new Error('x');
        }),
      },
      { result: false },
    );
    expect(await runGeneratorJob(h.deps)).toBe(EXIT_FAILED);
  });
});

describe('failureReason', () => {
  it('uses the typed reason, the message of other errors, and a stated fallback', () => {
    expect(failureReason(new GenerationWriteError('push_failed', 'Push rejected.'))).toBe(
      'Push rejected.',
    );
    expect(failureReason(new GenerationRulesRefusalError('no_use_case', 'Nothing derived.'))).toBe(
      'Nothing derived.',
    );
    expect(failureReason(new Error('plain'))).toBe('plain');
    expect(failureReason(new Error(''))).toBe('The run stopped unexpectedly.');
    expect(failureReason('odd')).toBe('The run stopped unexpectedly.');
  });
});

describe('cloneRepository', () => {
  it('clones from the given remote, and names the failure in plain language when git cannot', () => {
    const root = mkdtempSync(join(tmpdir(), 'clone-'));
    workspaces.push(root);
    const remote = join(root, 'remote');
    execFileSync('git', ['init', '--quiet', '--bare', join(remote, 'o', 'app.git')], {
      stdio: 'ignore',
    });
    cloneRepository('o/app', join(root, 'copy'), `file://${remote}`);
    expect(existsSync(join(root, 'copy', '.git'))).toBe(true);
    expect(() => cloneRepository('o/none', join(root, 'x'), `file://${remote}`)).toThrow(
      GenerationWriteError,
    );
    expect(() => cloneRepository('o/none', join(root, 'y'), `file://${remote}`)).toThrow(
      /cannot be cloned: /,
    );
  });
});
