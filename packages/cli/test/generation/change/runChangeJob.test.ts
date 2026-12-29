import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomainDesignError } from '../../../src/generation/domainDesignErrors.js';
import type { RenderedChange } from '../../../src/generation/change/changePlanFiles.js';
import type { WriteChangeCodeInput } from '../../../src/generation/change/writeChangeCode.js';
import type { ChangeInputs } from '../../../src/generation/generatorInputs.js';
import type { GeneratorReporter } from '../../../src/generation/generatorReporter.js';
import { runChangeJob, type ChangeDeps } from '../../../src/generation/runChangeJob.js';
import { EXIT_FAILED, EXIT_OK } from '../../../src/generation/runGeneratorJob.js';
import { GenerationWriteError } from '../../../src/generation/write/errors.js';
import { builtManifest, builtSchema, changeReply } from './fixtures/builtApp.js';
import { parseChangePlan } from '../../../src/generation/change/changePlan.js';

const inputs: ChangeInputs = {
  changeText: 'Add a fee to each loan.',
  changeManifest: JSON.stringify(builtManifest),
  useCase: 'mvp',
  repository: 'acme/app',
  reportUrl: 'https://app.test/report',
  reportToken: 'ws.secret',
  repoToken: 'tok',
  gatewayBaseUrl: 'https://gw.test',
  gatewayToken: 'gwtok',
};
const rules = {
  hostingUseCase: 'internal_tool',
  packs: [{ text: 'p' }],
  pathGuard: { allowedPaths: ['features/**'] },
  instructions: 'Add a fee to each loan.',
};
const parsed = parseChangePlan(
  changeReply(() => undefined),
  'internal_tool',
);
const entities = [{ id: 'entity-loan', name: 'Loan', filePath: 'prisma/schema/domain.prisma' }];
const screens = [{ id: 'screen-loans', name: 'Loans', filePath: 'app/loans/page.tsx' }];

const rendered: RenderedChange = {
  schemaWrites: [],
  screenWrites: [],
  logicWrites: [],
  deletions: [],
  entities,
  screens,
};

const workspaces: string[] = [];
afterEach(() => {
  while (workspaces.length) rmSync(workspaces.pop()!, { recursive: true, force: true });
});

function harness(
  overrides: Partial<ChangeDeps> = {},
  answers: { stage?: boolean; result?: boolean } = {},
) {
  const calls: string[] = [];
  const posted: unknown[] = [];
  const answer = (ok: boolean) => ({ ok, status: ok ? 200 : 500, detail: ok ? '' : 'refused' });
  const reporter: GeneratorReporter = {
    postStage: vi.fn(async (stage) => {
      calls.push(`stage:${stage}`);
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
  const workspace = mkdtempSync(join(tmpdir(), 'rcj-'));
  workspaces.push(workspace);
  const logs: string[] = [];
  const deps: ChangeDeps = {
    inputs,
    reporter,
    workspace,
    clone: vi.fn((repository: string, directory: string) => {
      calls.push(`clone:${repository}`);
      mkdirSync(join(directory, 'prisma/schema'), { recursive: true });
      writeFileSync(join(directory, 'prisma/schema/domain.prisma'), builtSchema);
    }),
    loadRules: vi.fn(async () => {
      calls.push('rules');
      return rules as never;
    }),
    design: vi.fn(async () => {
      calls.push('design');
      return { outcome: 'designed', parsed } as never;
    }),
    write: vi.fn(async (input: WriteChangeCodeInput) => {
      await input.onStage?.('change_screens', rendered);
      await input.onStage?.('change_domain_logic', rendered);
      calls.push('write');
      return { outcome: 'written', entities, screens, commitSha: 'abc123' } as never;
    }),
    log: (line) => logs.push(line),
    ...overrides,
  };
  return { deps, calls, posted, logs, workspace };
}

describe('a change run that succeeds', () => {
  it('reports the three change stages in order, then ONE succeeded result', async () => {
    const h = harness();
    expect(await runChangeJob(h.deps)).toBe(EXIT_OK);
    expect(h.calls).toEqual([
      'clone:acme/app',
      'rules',
      'stage:change_entities_schema',
      'design',
      'stage:change_screens',
      'stage:change_domain_logic',
      'write',
      'result:succeeded',
    ]);
    expect(h.posted).toEqual([
      {
        kind: 'result',
        outcome: 'succeeded',
        useCase: 'internal_tool',
        commitSha: 'abc123',
        entities,
        screens,
        hasMultipleDestinations: true,
      },
    ]);
  });

  it("loads the rules under the manifest's use case with the change as the instruction", async () => {
    const h = harness();
    await runChangeJob(h.deps);
    const directory = join(h.workspace, 'app');
    expect(h.deps.clone).toHaveBeenCalledWith('acme/app', directory);
    expect(h.deps.loadRules).toHaveBeenCalledWith({
      hostingUseCase: 'internal_tool',
      repositoryDir: directory,
      instructions: 'Add a fee to each loan.',
    });
  });

  it('falls back to the launch use case when the manifest names none', async () => {
    const h = harness({
      inputs: {
        ...inputs,
        changeManifest: JSON.stringify({ ...builtManifest, hostingUseCase: null }),
      },
    });
    await runChangeJob(h.deps);
    expect(vi.mocked(h.deps.loadRules!).mock.calls[0]![0].hostingUseCase).toBe('mvp');
  });

  it('hands the design step the change, the manifest, the schema as it stands and the allowed paths', async () => {
    const h = harness();
    await runChangeJob(h.deps);
    expect(h.deps.design).toHaveBeenCalledWith({
      changeText: 'Add a fee to each loan.',
      manifest: builtManifest,
      hostingUseCase: 'internal_tool',
      packs: rules.packs,
      allowedPaths: ['features/**'],
      currentSchema: builtSchema,
      gatewayBaseUrl: 'https://gw.test',
      gatewayToken: 'gwtok',
    });
  });

  it('designs against an empty schema when the copy has none', async () => {
    const h = harness({ clone: vi.fn() });
    await runChangeJob(h.deps);
    expect(vi.mocked(h.deps.design!).mock.calls[0]![0].currentSchema).toBe('');
  });

  it('hands the write step the reconciled change with the stored ids', async () => {
    const h = harness();
    await runChangeJob(h.deps);
    const sent = vi.mocked(h.deps.write!).mock.calls[0]![0];
    expect(sent.repositoryDir).toBe(join(h.workspace, 'app'));
    expect(sent.changeText).toBe('Add a fee to each loan.');
    expect(sent.gateway).toEqual({ baseUrl: 'https://gw.test', token: 'gwtok' });
    expect(sent.change.keptEntityIds).toEqual(['entity-equipment-item', 'entity-loan']);
    expect(sent.rules).toBe(rules);
  });

  it('logs a refused stage report and carries on', async () => {
    const h = harness({}, { stage: false });
    // Only the stage answers are refused; the result is accepted.
    vi.mocked(h.deps.reporter.postResult).mockResolvedValue({ ok: true, status: 200, detail: '' });
    expect(await runChangeJob(h.deps)).toBe(EXIT_OK);
    expect(h.logs).toContain('stage report change_entities_schema not accepted: refused');
  });

  it('runs with no log sink', async () => {
    const h = harness({ log: undefined }, { stage: false, result: false });
    expect(await runChangeJob(h.deps)).toBe(EXIT_FAILED);
  });
});

describe('a change run that does not succeed', () => {
  it('reports no_credit from the design step and writes nothing', async () => {
    const h = harness({
      design: vi.fn(async () => ({ outcome: 'no_credit', reason: 'Out.' }) as never),
    });
    expect(await runChangeJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.posted).toEqual([{ kind: 'result', outcome: 'no_credit', reason: 'Out.' }]);
    expect(h.deps.write).not.toHaveBeenCalled();
  });

  it('reports no_credit from the write step', async () => {
    const h = harness({
      write: vi.fn(async () => ({ outcome: 'no_credit', reason: 'Out.' }) as never),
    });
    expect(await runChangeJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.posted).toEqual([{ kind: 'result', outcome: 'no_credit', reason: 'Out.' }]);
  });

  it('reports the refused paths, and no result beside them', async () => {
    const h = harness({
      write: vi.fn(async () => ({ outcome: 'refused', refusedPaths: ['lib/db.ts'] }) as never),
    });
    expect(await runChangeJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.posted).toEqual([{ kind: 'refused_paths', paths: ['lib/db.ts'] }]);
  });

  it.each([
    [
      'a manifest that cannot be read',
      { inputs: { ...inputs, changeManifest: 'nope' } } as Partial<ChangeDeps>,
      /not valid JSON/,
    ],
    [
      'a clone that fails',
      {
        clone: () => {
          throw new Error('fatal: repository not found');
        },
      } as Partial<ChangeDeps>,
      /./,
    ],
    [
      'a design reply that cannot be read',
      {
        design: vi.fn(async () => {
          throw new DomainDesignError('invalid_reply', 'The reply is not a JSON object.');
        }),
      } as Partial<ChangeDeps>,
      /not a JSON object/,
    ],
    [
      'a write that fails',
      {
        write: vi.fn(async () => {
          throw new GenerationWriteError('write_failed', 'The change could not be written.');
        }),
      } as Partial<ChangeDeps>,
      /could not be written/,
    ],
  ])('reports ONE failed result for %s', async (_label, overrides, reason) => {
    const h = harness(overrides);
    expect(await runChangeJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toMatchObject({ kind: 'result', outcome: 'failed' });
    expect((h.posted[0] as { reason: string }).reason).toMatch(reason);
  });

  it('refuses a design that cites an id the app does not have', async () => {
    const h = harness({
      design: vi.fn(
        async () =>
          ({
            outcome: 'designed',
            parsed: {
              ...parsed,
              cited: { entities: ['entity-ghost', null], screens: [null, null] },
            },
          }) as never,
      ),
    });
    expect(await runChangeJob(h.deps)).toBe(EXIT_FAILED);
    expect((h.posted[0] as { reason: string }).reason).toMatch(/does not have/);
    expect(h.deps.write).not.toHaveBeenCalled();
  });

  it('fails the run when the result report is not accepted, and says why', async () => {
    const h = harness({}, { result: false });
    expect(await runChangeJob(h.deps)).toBe(EXIT_FAILED);
    expect(h.logs).toContain('result report not accepted: refused');
  });
});
