import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HOSTING_USE_CASES } from '../../../../lib/hosting/vocabulary';
import {
  GenerationRulesLoadError,
  GenerationRulesRefusalError,
} from '../../src/generation/errors.js';
import {
  SERVED_HOSTING_USE_CASES,
  loadGenerationRules,
} from '../../src/generation/loadGenerationRules.js';
import { defaultPackDirectory } from '../../src/generation/rulePackLoader.js';
import { ExtensionPointsError } from '../../src/generation/starterExtensions/errors.js';

const BANNED_ENGLISH = ['proto', 'type'].join('');
const BANNED_CHINESE = String.fromCharCode(0x539f, 0x578b);

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'generation-rules-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const header = (file: string, key: string): string =>
  `> **pack: \`${file}\`** · **Routed by:** \`${key}\``;
const SHARED = ['a-shared.md', 'b-shared.md'];

/** A pack folder: two shared packs and one pack per served use case, each with a body line. */
function packFolder(overrides: Record<string, string | null> = {}): string {
  const dir = tempDir();
  const files: Record<string, string> = {
    'a-shared.md': `${header('a-shared.md', 'always')}\n\nShared A.\n`,
    'b-shared.md': `${header('b-shared.md', 'always')}\n\nShared B.\n`,
    'use-case-internal-tool.md': `${header('use-case-internal-tool.md', 'hostingUseCase = internal_tool')}\n\nInternal.\n`,
    'use-case-mvp.md': `${header('use-case-mvp.md', 'hostingUseCase = mvp')}\n\nMvp.\n`,
  };
  for (const [name, text] of Object.entries(overrides)) {
    if (text === null) delete files[name];
    else files[name] = text;
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const contract = (allowed: string[]): string =>
  ['## Allowed', '```', ...allowed, '```', '## Off limits', '```', 'lib/auth/**', '```'].join('\n');

function copyWith(allowed: string[]): string {
  const dir = tempDir();
  writeFileSync(join(dir, 'EXTENSION_POINTS.md'), contract(allowed));
  return dir;
}

describe('loadGenerationRules routing', () => {
  it('returns the shared packs then the internal_tool pack, echoing the value', async () => {
    const result = await loadGenerationRules({
      hostingUseCase: 'internal_tool',
      repositoryDir: copyWith(['features/**']),
      instructions: 'Build a loan tracker.',
      packDir: packFolder(),
    });
    expect(result.hostingUseCase).toBe('internal_tool');
    expect(result.packs.map((p) => p.id)).toEqual([
      'a-shared',
      'b-shared',
      'use-case-internal-tool',
    ]);
    expect(result.packs.map((p) => p.route)).toEqual([
      { kind: 'shared' },
      { kind: 'shared' },
      { kind: 'use_case', hostingUseCase: 'internal_tool' },
    ]);
    expect(result.packs[2]?.text).toContain('Internal.');
    expect(result.packs[0]?.text.split('\n')[0]).toBe(header('a-shared.md', 'always'));
  });

  it('returns the shared packs then the mvp pack, and the two sets differ only by the use-case pack', async () => {
    const packDir = packFolder();
    const repositoryDir = copyWith(['features/**']);
    const internal = await loadGenerationRules({
      hostingUseCase: 'internal_tool',
      repositoryDir,
      instructions: 'x',
      packDir,
    });
    const mvp = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir,
      instructions: 'x',
      packDir,
    });
    expect(mvp.hostingUseCase).toBe('mvp');
    expect(mvp.packs.map((p) => p.id)).toEqual(['a-shared', 'b-shared', 'use-case-mvp']);
    expect(mvp.packs.slice(0, 2)).toEqual(internal.packs.slice(0, 2));
    expect(mvp.packs[2]).not.toEqual(internal.packs[2]);
  });

  it('orders each group by file name regardless of directory order', async () => {
    const packDir = packFolder({
      'z-shared.md': `${header('z-shared.md', 'always')}\n`,
      'a-shared.md': `${header('a-shared.md', 'always')}\n`,
    });
    const result = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir: copyWith(['x']),
      instructions: 'x',
      packDir,
    });
    expect(result.packs.map((p) => p.id)).toEqual([
      'a-shared',
      'b-shared',
      'z-shared',
      'use-case-mvp',
    ]);
  });

  it('carries the instructions back unchanged and exposes no other use-case field', async () => {
    const instructions = '  Keep   this\nexactly.  ';
    const result = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir: copyWith(['x']),
      instructions,
      packDir: packFolder(),
    });
    expect(result.instructions).toBe(instructions);
    expect(Object.keys(result).sort()).toEqual([
      'hostingUseCase',
      'instructions',
      'packs',
      'pathGuard',
    ]);
  });

  it('finds the eight shipped packs from source by default and loads both served values', async () => {
    const files = readdirSync(defaultPackDirectory()).sort();
    expect(files).toEqual([
      'ai-actions.md',
      'domain-logic.md',
      'domain-schema.md',
      'extension-points.md',
      'no-tests.md',
      'screens.md',
      'use-case-internal-tool.md',
      'use-case-mvp.md',
    ]);
    const repositoryDir = copyWith(['features/**']);
    for (const useCase of SERVED_HOSTING_USE_CASES) {
      const result = await loadGenerationRules({
        hostingUseCase: useCase,
        repositoryDir,
        instructions: 'x',
      });
      expect(result.packs).toHaveLength(7);
      expect(result.packs.filter((p) => p.route.kind === 'shared')).toHaveLength(6);
    }
  });
});

describe('loadGenerationRules refusals', () => {
  it.each([null, undefined, ''])('refuses %s with no_use_case', async (value) => {
    await expect(
      loadGenerationRules({
        hostingUseCase: value,
        repositoryDir: copyWith(['x']),
        instructions: 'x',
        packDir: packFolder(),
      }),
    ).rejects.toMatchObject({
      name: 'GenerationRulesRefusalError',
      code: 'no_use_case',
      received: null,
    });
  });

  it('decides each value of the shipped list: served load, the rest refuse as not served', async () => {
    expect([...SERVED_HOSTING_USE_CASES]).toEqual(['internal_tool', 'mvp']);
    for (const served of SERVED_HOSTING_USE_CASES) expect(HOSTING_USE_CASES).toContain(served);
    for (const useCase of HOSTING_USE_CASES) {
      const call = loadGenerationRules({
        hostingUseCase: useCase,
        repositoryDir: copyWith(['x']),
        instructions: 'x',
        packDir: packFolder(),
      });
      if ((SERVED_HOSTING_USE_CASES as readonly string[]).includes(useCase)) {
        await expect(call).resolves.toMatchObject({ hostingUseCase: useCase });
      } else {
        await expect(call).rejects.toMatchObject({
          code: 'use_case_not_served',
          received: useCase,
        });
      }
    }
    expect(HOSTING_USE_CASES).toContain('planned_product');
  });

  it.each(['Internal_Tool', 'planned_product', 'something else'])(
    'refuses %s as not served, naming the value',
    async (value) => {
      const error = await loadGenerationRules({
        hostingUseCase: value,
        repositoryDir: copyWith(['x']),
        instructions: 'x',
        packDir: packFolder(),
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GenerationRulesRefusalError);
      expect(error).toMatchObject({ code: 'use_case_not_served', received: value });
      expect((error as Error).message).toContain(value);
    },
  );

  it('decides before reading anything: nonexistent directories still refuse, not fail on disk', async () => {
    const missing = join(tmpdir(), 'does-not-exist-generation-rules');
    await expect(
      loadGenerationRules({
        hostingUseCase: null,
        repositoryDir: missing,
        instructions: 'x',
        packDir: missing,
      }),
    ).rejects.toMatchObject({ code: 'no_use_case' });
    await expect(
      loadGenerationRules({
        hostingUseCase: 'planned_product',
        repositoryDir: missing,
        instructions: 'x',
        packDir: missing,
      }),
    ).rejects.toMatchObject({ code: 'use_case_not_served' });
  });

  it('spells the retired word in no code, name or reason', async () => {
    const refusal = await loadGenerationRules({
      hostingUseCase: 'planned_product',
      repositoryDir: 'x',
      instructions: 'x',
    }).catch((e: unknown) => e as GenerationRulesRefusalError);
    const sample = [
      (refusal as GenerationRulesRefusalError).code,
      (refusal as Error).message,
      ...SERVED_HOSTING_USE_CASES,
    ]
      .join(' ')
      .toLowerCase();
    expect(sample).not.toContain(BANNED_ENGLISH);
    expect(sample).not.toContain(BANNED_CHINESE);
  });
});

describe('loadGenerationRules load failures', () => {
  const base = { hostingUseCase: 'mvp' as const, instructions: 'x' };

  it.each(['', '   \n'])('raises instructions_blank for %j', async (instructions) => {
    await expect(
      loadGenerationRules({
        ...base,
        instructions,
        repositoryDir: copyWith(['x']),
        packDir: packFolder(),
      }),
    ).rejects.toMatchObject({ name: 'GenerationRulesLoadError', code: 'instructions_blank' });
  });

  it('names the contract path when the copy has no extension contract, with the cause', async () => {
    const repositoryDir = tempDir();
    const error = await loadGenerationRules({
      ...base,
      repositoryDir,
      packDir: packFolder(),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GenerationRulesLoadError);
    expect(error).toMatchObject({
      code: 'contract_missing',
      target: join(repositoryDir, 'EXTENSION_POINTS.md'),
    });
    expect((error as Error).message).toContain(join(repositoryDir, 'EXTENSION_POINTS.md'));
    expect((error as Error).cause).toBeInstanceOf(ExtensionPointsError);
  });

  it('lets the parser’s own error through for a contract without a block', async () => {
    const repositoryDir = tempDir();
    writeFileSync(join(repositoryDir, 'EXTENSION_POINTS.md'), '# nothing');
    await expect(
      loadGenerationRules({ ...base, repositoryDir, packDir: packFolder() }),
    ).rejects.toMatchObject({
      name: 'ExtensionPointsError',
      code: 'missing_allowed_block',
    });
  });

  it('fails when the pack folder cannot be read', async () => {
    const packDir = join(tempDir(), 'nope');
    await expect(
      loadGenerationRules({ ...base, repositoryDir: copyWith(['x']), packDir }),
    ).rejects.toMatchObject({ code: 'pack_unreadable', target: packDir });
  });

  it('fails when a pack file cannot be read as a file', async () => {
    const packDir = packFolder();
    mkdirSync(join(packDir, 'a-directory.md'));
    await expect(
      loadGenerationRules({ ...base, repositoryDir: copyWith(['x']), packDir }),
    ).rejects.toMatchObject({ code: 'pack_unreadable' });
  });

  it.each([
    ['an empty file', ''],
    ['a header that is not one', 'no header here\n'],
    ['a header naming another file', header('other.md', 'always')],
  ])('fails on %s', async (_name, text) => {
    const packDir = packFolder({ 'a-shared.md': text });
    await expect(
      loadGenerationRules({ ...base, repositoryDir: copyWith(['x']), packDir }),
    ).rejects.toMatchObject({ code: 'pack_header_invalid', target: 'a-shared.md' });
  });

  it.each(['sometimes', 'hostingUseCase = planned_product', 'hostingUseCase = '])(
    'fails on the unrecognised route %j',
    async (key) => {
      const packDir = packFolder({ 'a-shared.md': `${header('a-shared.md', key)}\n` });
      await expect(
        loadGenerationRules({ ...base, repositoryDir: copyWith(['x']), packDir }),
      ).rejects.toMatchObject({ code: 'pack_route_unknown', target: 'a-shared.md' });
    },
  );

  it('never falls back to the shared packs, nor to the other use case, when the served pack is missing', async () => {
    const packDir = packFolder({ 'use-case-mvp.md': null });
    const error = await loadGenerationRules({
      ...base,
      repositoryDir: copyWith(['x']),
      packDir,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'pack_missing_for_use_case', target: 'mvp' });
    await expect(
      loadGenerationRules({
        ...base,
        hostingUseCase: 'internal_tool',
        repositoryDir: copyWith(['x']),
        packDir,
      }),
    ).resolves.toBeDefined();
  });
});

describe('the guard comes from the copy being written', () => {
  it('returns identical packs and guards whose allowed lists differ with each copy’s contract', async () => {
    const packDir = packFolder();
    const one = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir: copyWith(['one/**']),
      instructions: 'x',
      packDir,
    });
    const two = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir: copyWith(['two/**', 'extra.ts']),
      instructions: 'x',
      packDir,
    });
    expect(one.packs).toEqual(two.packs);
    expect(one.pathGuard.allowedPaths).toEqual(['one/**']);
    expect(two.pathGuard.allowedPaths).toEqual(['two/**', 'extra.ts']);
    expect(one.pathGuard.checkPaths(['one/a.ts'])).toEqual({ ok: true });
    expect(one.pathGuard.checkPaths(['two/a.ts'])).toEqual({
      ok: false,
      refusedPaths: ['two/a.ts'],
    });
    expect(two.pathGuard.checkPaths(['two/a.ts', 'lib/auth/x.ts'])).toEqual({
      ok: false,
      refusedPaths: ['lib/auth/x.ts'],
    });
  });

  it('carries no path list of its own in any pack, so a pack never names the copy’s paths', async () => {
    const result = await loadGenerationRules({
      hostingUseCase: 'internal_tool',
      repositoryDir: copyWith(['features/**']),
      instructions: 'x',
    });
    const all = result.packs.map((p) => p.text).join('\n');
    for (const entry of [
      'features/**',
      'prisma/migrations/**',
      'lib/auth/**',
      '@motir/design-system',
    ]) {
      expect(all).not.toContain(entry);
    }
  });
});
