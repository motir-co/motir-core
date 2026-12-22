import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDomainPlan } from '../../../src/generation/domainPlan.js';
import type { GatewayModelCall } from '../../../src/generation/gatewayModel.js';
import { loadGenerationRules } from '../../../src/generation/loadGenerationRules.js';
import { commitToDefaultBranch } from '../../../src/generation/write/commitToDefaultBranch.js';
import { GenerationWriteError } from '../../../src/generation/write/errors.js';
import { writeDomainCode } from '../../../src/generation/write/writeDomainCode.js';
import { asText, validReply } from '../fixtures/domainReplies.js';
import {
  createStarterRepository,
  git,
  type StarterRepository,
} from './fixtures/starterRepository.js';
import { validCodeReply } from './fixtures/writeReplies.js';

const plan = parseDomainPlan(asText(validReply), 'internal_tool');
const gateway = { baseUrl: 'https://gateway.test', token: 'tok' };
const NOW = () => new Date('2026-12-22T10:20:30.000Z');

let starter: StarterRepository;
afterEach(() => starter?.cleanup());

const modelReturning = (text: string): GatewayModelCall =>
  vi.fn<GatewayModelCall>().mockResolvedValue({ outcome: 'reply', content: text });
const goodModel = () => modelReturning(JSON.stringify(validCodeReply(plan)));

async function run(overrides: Partial<Parameters<typeof writeDomainCode>[0]> = {}) {
  const rules = await loadGenerationRules({
    hostingUseCase: 'internal_tool',
    repositoryDir: starter.dir,
    instructions: 'Build the app.',
  });
  return writeDomainCode({
    repositoryDir: starter.dir,
    domainPlan: plan,
    rules,
    gateway,
    modelCall: goodModel(),
    now: NOW,
    ...overrides,
  });
}

describe('writeDomainCode', () => {
  it('writes the plan and the generated files as ONE commit pushed to the default branch', async () => {
    starter = createStarterRepository();
    const before = starter.remoteHead();
    const result = await run();
    expect(result.outcome).toBe('written');
    if (result.outcome !== 'written') return;
    expect(result.entities.map((e) => e.name)).toEqual(['Equipment Item', 'Loan']);
    expect(result.screens.map((s) => s.filePath)).toEqual([
      'app/(authed)/(domain)/equipment-list/page.tsx',
      'app/(authed)/(domain)/loans/page.tsx',
    ]);
    expect(starter.remoteHead()).toBe(result.commitSha);
    expect(git(starter.dir, 'rev-list', '--count', `${before}..HEAD`)).toBe('1');
    expect(git(starter.dir, 'status', '--porcelain')).toBe('');
    const files = git(starter.dir, 'show', '--name-only', '--format=', 'HEAD').split('\n');
    expect(files).toContain('prisma/migrations/20261222102030_add_domain_models/migration.sql');
    expect(files).toContain('messages/zh.json');
    expect(files).toContain('features/loans/reminder.ts');
    expect(git(starter.dir, 'log', '-1', '--format=%an')).toBe('Fixture Author');
    expect(git(starter.dir, 'branch', '--list')).toBe('* main');
  });

  it("refuses before writing anything when a path is outside the contract, with the guard's own list", async () => {
    starter = createStarterRepository();
    const reply = validCodeReply(plan);
    reply.files.push(
      { path: 'app/page.tsx', content: 'export default 1;\n' },
      { path: 'lib/db.ts', content: 'x' },
    );
    const before = starter.remoteHead();
    const result = await run({ modelCall: modelReturning(JSON.stringify(reply)) });
    expect(result).toEqual({ outcome: 'refused', refusedPaths: ['app/page.tsx', 'lib/db.ts'] });
    expect(git(starter.dir, 'status', '--porcelain')).toBe('');
    expect(starter.remoteHead()).toBe(before);
  });

  it('puts the whole path set to the guard in ONE call', async () => {
    starter = createStarterRepository();
    const rules = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir: starter.dir,
      instructions: 'b',
    });
    const checkPaths = vi.fn(rules.pathGuard.checkPaths);
    await writeDomainCode({
      repositoryDir: starter.dir,
      domainPlan: { ...plan, hostingUseCase: 'mvp' },
      rules: { ...rules, pathGuard: { ...rules.pathGuard, checkPaths } },
      gateway,
      modelCall: goodModel(),
      now: NOW,
    });
    expect(checkPaths).toHaveBeenCalledTimes(1);
    expect(checkPaths.mock.calls[0]![0]).toContain('prisma/schema/domain.prisma');
    expect(checkPaths.mock.calls[0]![0]).toContain('messages/en.json');
  });

  it('returns no_credit without touching the copy', async () => {
    starter = createStarterRepository();
    const call = vi
      .fn<GatewayModelCall>()
      .mockResolvedValue({ outcome: 'no_credit', reason: 'Out.' });
    expect(await run({ modelCall: call })).toEqual({ outcome: 'no_credit', reason: 'Out.' });
    expect(git(starter.dir, 'status', '--porcelain')).toBe('');
  });

  it('refuses a reply that rewrites a file the copy already has', async () => {
    starter = createStarterRepository();
    const reply = validCodeReply(plan);
    reply.files.push({ path: 'features/index.ts', content: 'export const x = 1;\n' });
    await expect(run({ modelCall: modelReturning(JSON.stringify(reply)) })).rejects.toMatchObject({
      code: 'reply_invalid',
      reason: expect.stringContaining('already exists'),
    });
    expect(git(starter.dir, 'status', '--porcelain')).toBe('');
  });

  it('refuses a message key that already exists in a catalogue', async () => {
    starter = createStarterRepository();
    const reply = validCodeReply(plan);
    reply.messages = { en: { 'domain.x': 'a' }, zh: { 'domain.x': 'b' } };
    writeFileSync(join(starter.dir, 'messages/zh.json'), '{ "domain": { "x": "taken" } }\n');
    await expect(run({ modelCall: modelReturning(JSON.stringify(reply)) })).rejects.toMatchObject({
      code: 'domain_key_exists',
    });
  });

  it('does not let the model name a migration or schema file', async () => {
    starter = createStarterRepository();
    const reply = validCodeReply(plan);
    reply.files.push({ path: 'prisma/schema/domain.prisma', content: 'x' });
    await expect(run({ modelCall: modelReturning(JSON.stringify(reply)) })).rejects.toMatchObject({
      code: 'reply_invalid',
    });
  });

  it('refuses a banned word in what the renderer adds from the plan', async () => {
    starter = createStarterRepository();
    const word = ['proto', 'type'].join('');
    const banned = {
      ...plan,
      entities: plan.entities.map((e, i) =>
        i === 0
          ? {
              ...e,
              fields: [...e.fields, { name: word, kind: 'string' as const, required: false }],
            }
          : e,
      ),
    };
    await expect(run({ domainPlan: banned })).rejects.toMatchObject({ code: 'banned_word' });
    expect(git(starter.dir, 'status', '--porcelain')).toBe('');
  });

  it('reports a copy it cannot read', async () => {
    starter = createStarterRepository();
    const rules = await loadGenerationRules({
      hostingUseCase: 'internal_tool',
      repositoryDir: starter.dir,
      instructions: 'b',
    });
    git(starter.dir, 'rm', '-q', 'messages/zh.json');
    await expect(
      writeDomainCode({
        repositoryDir: starter.dir,
        domainPlan: plan,
        rules,
        gateway,
        modelCall: goodModel(),
      }),
    ).rejects.toMatchObject({ code: 'repository_unreadable' });
    git(starter.dir, 'reset', '-q', '--hard');
    git(starter.dir, 'rm', '-q', '-r', 'prisma/migrations');
    await expect(
      writeDomainCode({
        repositoryDir: starter.dir,
        domainPlan: plan,
        rules,
        gateway,
        modelCall: goodModel(),
      }),
    ).rejects.toMatchObject({ code: 'repository_unreadable' });
  });

  it('works without the optional extension files and with the default clock and committer', async () => {
    starter = createStarterRepository();
    git(starter.dir, 'rm', '-q', 'features/index.ts', 'app/(authed)/(domain)/layout.tsx');
    git(starter.dir, 'commit', '-q', '-m', 'drop');
    git(starter.dir, 'push', '-q', 'origin', 'main');
    const result = await run({ now: undefined });
    expect(result.outcome).toBe('written');
  });

  it('restores the copy and raises a typed failure when the push is rejected', async () => {
    starter = createStarterRepository();
    const head = git(starter.dir, 'rev-parse', 'HEAD');
    git(starter.remote, 'config', 'receive.denyCurrentBranch', 'ignore');
    writeFileSync(join(starter.remote, 'hooks/pre-receive'), '#!/bin/sh\necho no >&2\nexit 1\n', {
      mode: 0o755,
    });
    await expect(run()).rejects.toMatchObject({ code: 'push_failed' });
    expect(git(starter.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(starter.dir, 'status', '--porcelain')).toBe('');
  });

  it('restores the files it wrote when the commit step fails', async () => {
    starter = createStarterRepository();
    const commit = vi.fn(() => {
      throw new GenerationWriteError('commit_failed', 'nope');
    });
    await expect(run({ commit })).rejects.toMatchObject({ code: 'commit_failed' });
    expect(git(starter.dir, 'status', '--porcelain')).toBe('');
    expect(starter.read('prisma/schema/domain.prisma')).not.toContain('model EquipmentItem');
  });

  it('restores the files already written when a later write fails', async () => {
    starter = createStarterRepository();
    const reply = validCodeReply(plan);
    // `features` is a file in the copy, so a file under it cannot be created.
    reply.files.push({ path: 'features/index.ts/inner.ts', content: 'x' });
    writeFileSync(join(starter.dir, 'features/index.ts'), 'export {};\n');
    await expect(run({ modelCall: modelReturning(JSON.stringify(reply)) })).rejects.toMatchObject({
      code: 'write_failed',
    });
    expect(git(starter.dir, 'status', '--porcelain')).toBe('');
  });
});

describe('commitToDefaultBranch', () => {
  const commit = (paths: string[]) =>
    commitToDefaultBranch({ repositoryDir: starter.dir, paths, message: 'feat: x' });

  it('refuses when the default branch cannot be told', () => {
    starter = createStarterRepository();
    git(starter.dir, 'remote', 'set-head', 'origin', '--delete');
    expect(() => commit(['features/index.ts'])).toThrowError(/default branch cannot be told/);
  });

  it('refuses when the checkout is on another branch, and creates no branch', () => {
    starter = createStarterRepository();
    git(starter.dir, 'checkout', '-q', '-b', 'side');
    expect(() => commit(['features/index.ts'])).toThrowError(/not the default branch/);
    expect(git(starter.dir, 'branch', '--list')).toContain('side');
  });

  it('refuses a checkout with no commit', () => {
    starter = createStarterRepository();
    git(starter.dir, 'update-ref', '-d', 'refs/heads/main');
    expect(() => commit(['features/index.ts'])).toThrowError(/no commit to build on/);
  });

  it('refuses paths git cannot stage', () => {
    starter = createStarterRepository();
    expect(() => commit(['missing/file.ts'])).toThrowError(/could not be staged/);
  });

  it('restores the index when git refuses the commit', () => {
    starter = createStarterRepository();
    writeFileSync(join(starter.dir, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    });
    writeFileSync(join(starter.dir, 'features/new.ts'), 'x');
    expect(() => commit(['features/new.ts'])).toThrowError(/commit was refused/);
    expect(git(starter.dir, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('commits only the named paths', () => {
    starter = createStarterRepository();
    writeFileSync(join(starter.dir, 'features/new.ts'), 'x');
    writeFileSync(join(starter.dir, 'features/other.ts'), 'y');
    const sha = commit(['features/new.ts']);
    expect(git(starter.dir, 'show', '--name-only', '--format=', sha)).toBe('features/new.ts');
    expect(git(starter.dir, 'status', '--porcelain')).toBe('?? features/other.ts');
  });
});
