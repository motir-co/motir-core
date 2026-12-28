import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReconciledChange } from '../../../src/generation/change/changePlan.js';
import {
  changeCommitMessage,
  CURRENT_FILES_BUDGET,
  domainFiles,
  writeChangeCode,
  type WriteChangeCodeInput,
} from '../../../src/generation/change/writeChangeCode.js';
import type { GatewayModelCall } from '../../../src/generation/gatewayModel.js';
import { loadGenerationRules } from '../../../src/generation/loadGenerationRules.js';
import { writeDomainCode } from '../../../src/generation/write/writeDomainCode.js';
import {
  createStarterRepository,
  git,
  type StarterRepository,
} from '../write/fixtures/starterRepository.js';
import { validCodeReply } from '../write/fixtures/writeReplies.js';
import { builtPlan, BUILT_AT, CHANGED_AT, reconciled } from './fixtures/builtApp.js';

const gateway = { baseUrl: 'https://gateway.test', token: 'tok' };
const PEOPLE_PAGE = 'app/(authed)/(domain)/people/page.tsx';
const LOANS_PAGE = 'app/(authed)/(domain)/loans/page.tsx';
const EQUIPMENT_PAGE = 'app/(authed)/(domain)/equipment-list/page.tsx';
const MIGRATION = 'prisma/migrations/20261227080910_change_domain_models/migration.sql';

let app: StarterRepository;
afterEach(() => app?.cleanup());

const replying = (reply: unknown): GatewayModelCall =>
  vi.fn<GatewayModelCall>().mockResolvedValue({ outcome: 'reply', content: JSON.stringify(reply) });

const rulesOf = (dir: string) =>
  loadGenerationRules({ hostingUseCase: 'internal_tool', repositoryDir: dir, instructions: 'x' });

/** A starter copy with the worked idea's first build committed and pushed. */
async function builtApp(): Promise<StarterRepository> {
  const starter = createStarterRepository();
  const built = await writeDomainCode({
    repositoryDir: starter.dir,
    domainPlan: builtPlan,
    rules: await rulesOf(starter.dir),
    gateway,
    modelCall: replying(validCodeReply(builtPlan)),
    now: () => BUILT_AT,
  });
  expect(built.outcome).toBe('written');
  return starter;
}

const addPeople = (): ReconciledChange =>
  reconciled((reply) => {
    (reply.entities[1]!.fields as unknown[]).push({ name: 'fee', kind: 'int', required: false });
    reply.entities.push({
      name: 'Person',
      fields: [{ name: 'name', kind: 'string', required: true }],
    });
    reply.screens.push({ name: 'People', destination: 'People', entities: ['Person'] });
  });
const peopleReply = () => ({
  files: [
    { path: PEOPLE_PAGE, content: "export default function Page() { return 'People'; }\n" },
    { path: LOANS_PAGE, content: "export default function Page() { return 'Loans and fees'; }\n" },
    { path: 'features/people/actions.ts', content: 'export const add = 1;\n' },
  ],
  messages: { en: { 'domain.people.title': 'People' }, zh: { 'domain.people.title': '人员' } },
});

async function run(overrides: Partial<WriteChangeCodeInput> = {}) {
  return writeChangeCode({
    repositoryDir: app.dir,
    changeText: 'Add people and a fee on each loan.',
    change: addPeople(),
    rules: await rulesOf(app.dir),
    gateway,
    modelCall: replying(peopleReply()),
    now: () => CHANGED_AT,
    ...overrides,
  });
}

describe('writeChangeCode', () => {
  it('lands the whole change as ONE commit pushed to the default branch', async () => {
    app = await builtApp();
    const before = app.remoteHead();
    const result = await run();
    expect(result.outcome).toBe('written');
    if (result.outcome !== 'written') return;
    expect(app.remoteHead()).toBe(result.commitSha);
    expect(git(app.dir, 'rev-list', '--count', `${before}..HEAD`)).toBe('1');
    expect(git(app.dir, 'status', '--porcelain')).toBe('');
    expect(git(app.dir, 'log', '-1', '--format=%s')).toBe(
      'feat: Add people and a fee on each loan.',
    );
    expect(git(app.dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(
      [
        LOANS_PAGE,
        PEOPLE_PAGE,
        'features/people/actions.ts',
        'messages/en.json',
        'messages/zh.json',
        MIGRATION,
        'prisma/schema/domain.prisma',
      ].sort(),
    );
    expect(result.entities.map((entity) => entity.id)).toEqual([
      'entity-equipment-item',
      'entity-loan',
      'entity-person',
    ]);
    expect(result.screens.map((screen) => screen.filePath)).toEqual([
      EQUIPMENT_PAGE,
      LOANS_PAGE,
      PEOPLE_PAGE,
    ]);
  });

  it('touches no existing migration and keeps what the first build wrote', async () => {
    app = await builtApp();
    const first = 'prisma/migrations/20261222102030_add_domain_models/migration.sql';
    const before = app.read(first);
    await run();
    expect(app.read(first)).toBe(before);
    expect(app.read('prisma/schema/domain.prisma')).toContain('  fee Int? @map("fee")');
    expect(app.read(MIGRATION)).toContain('CREATE TABLE "person"');
    expect(app.read('messages/en.json')).toContain('Loans');
  });

  it('shows the model the domain files as they stand', async () => {
    app = await builtApp();
    const modelCall = replying(peopleReply());
    await run({ modelCall });
    const user = vi.mocked(modelCall).mock.calls[0]![0].user;
    expect(user).toContain('prisma/schema/domain.prisma');
    expect(user).toContain(LOANS_PAGE);
    expect(user).toContain('features/loans/reminder.ts');
  });

  it('shows the model the schema as the change leaves it', async () => {
    app = await builtApp();
    const modelCall = replying(peopleReply());
    await run({ modelCall });
    const { user } = vi.mocked(modelCall).mock.calls[0]![0];
    expect(user).toContain('  fee Int? @map(\\"fee\\")');
    expect(user).toContain('model Person {');
  });

  it('refuses a kind a stored field cannot take before the code is asked for', async () => {
    app = await builtApp();
    const modelCall = replying(peopleReply());
    const change = reconciled((reply) => {
      (reply.entities[0]!.fields as Record<string, unknown>[])[0]!.kind = 'int';
    });
    await expect(run({ modelCall, change })).rejects.toMatchObject({ code: 'plan_unrenderable' });
    expect(modelCall).not.toHaveBeenCalled();
    expect(git(app.dir, 'status', '--porcelain')).toBe('');
  });

  it('announces the screens and the logic stages in order, each before its files', async () => {
    app = await builtApp();
    const seen: string[] = [];
    await run({
      onStage: async (stage) => {
        seen.push(`${stage}:${existsSync(join(app.dir, PEOPLE_PAGE))}`);
      },
    });
    expect(seen).toEqual(['change_screens:false', 'change_domain_logic:true']);
  });

  it("deletes a removed screen's page in the same commit", async () => {
    app = await builtApp();
    const change = reconciled((reply) => {
      reply.screens.shift();
    });
    const result = await run({
      change,
      modelCall: replying({ files: [], messages: { en: {}, zh: {} } }),
    });
    expect(result.outcome).toBe('written');
    expect(existsSync(join(app.dir, EQUIPMENT_PAGE))).toBe(false);
    expect(git(app.dir, 'show', '--name-status', '--format=', 'HEAD')).toBe(`D\t${EQUIPMENT_PAGE}`);
    expect(git(app.dir, 'status', '--porcelain')).toBe('');
  });

  it("refuses before writing anything when a path is outside the contract, with the guard's own list", async () => {
    app = await builtApp();
    const reply = peopleReply();
    reply.files.push({ path: 'lib/db.ts', content: 'x' });
    const before = app.remoteHead();
    expect(await run({ modelCall: replying(reply) })).toEqual({
      outcome: 'refused',
      refusedPaths: ['lib/db.ts'],
    });
    expect(git(app.dir, 'status', '--porcelain')).toBe('');
    expect(app.remoteHead()).toBe(before);
  });

  it('puts every write and every deletion to the guard in ONE call', async () => {
    app = await builtApp();
    const rules = await rulesOf(app.dir);
    const checkPaths = vi.fn(rules.pathGuard.checkPaths);
    const change = reconciled((reply) => {
      reply.screens.shift();
      reply.screens.push({ name: 'People', destination: 'People', entities: ['Loan'] });
    });
    await run({
      change,
      rules: { ...rules, pathGuard: { ...rules.pathGuard, checkPaths } },
      modelCall: replying({
        files: [{ path: PEOPLE_PAGE, content: 'export default 1;\n' }],
        messages: { en: {}, zh: {} },
      }),
    });
    expect(checkPaths).toHaveBeenCalledTimes(1);
    expect(checkPaths.mock.calls[0]![0]).toEqual([PEOPLE_PAGE, EQUIPMENT_PAGE]);
  });

  it('refuses a migration path that already exists, and writes nothing', async () => {
    app = await builtApp();
    const before = app.remoteHead();
    // The migration appears after the copy was read and before the paths are checked.
    const result = await run({
      now: () => {
        mkdirSync(join(app.dir, 'prisma/migrations/20261227080910_change_domain_models'));
        writeFileSync(join(app.dir, MIGRATION), '-- earlier\n');
        return CHANGED_AT;
      },
    });
    expect(result).toEqual({ outcome: 'refused', refusedPaths: [MIGRATION] });
    expect(app.read(MIGRATION)).toBe('-- earlier\n');
    expect(existsSync(join(app.dir, PEOPLE_PAGE))).toBe(false);
    expect(app.remoteHead()).toBe(before);
  });

  it('names a refused existing migration once when the guard refuses it too', async () => {
    app = await builtApp();
    const rules = await rulesOf(app.dir);
    const result = await run({
      rules: {
        ...rules,
        pathGuard: {
          ...rules.pathGuard,
          checkPaths: () => ({ ok: false, refusedPaths: [MIGRATION] }) as never,
        },
      },
      now: () => {
        mkdirSync(join(app.dir, 'prisma/migrations/20261227080910_change_domain_models'));
        writeFileSync(join(app.dir, MIGRATION), '-- earlier\n');
        return CHANGED_AT;
      },
    });
    expect(result).toEqual({ outcome: 'refused', refusedPaths: [MIGRATION] });
  });

  it('returns no_credit without touching the copy', async () => {
    app = await builtApp();
    const call = vi
      .fn<GatewayModelCall>()
      .mockResolvedValue({ outcome: 'no_credit', reason: 'Out.' });
    expect(await run({ modelCall: call })).toEqual({ outcome: 'no_credit', reason: 'Out.' });
    expect(git(app.dir, 'status', '--porcelain')).toBe('');
  });

  it('refuses a change that writes nothing', async () => {
    app = await builtApp();
    await expect(
      run({
        change: reconciled(() => undefined),
        modelCall: replying({ files: [], messages: { en: {}, zh: {} } }),
      }),
    ).rejects.toMatchObject({ code: 'reply_incomplete' });
  });

  it('restores the checkout when the commit fails, new files and deleted ones included', async () => {
    app = await builtApp();
    const change = reconciled((reply) => {
      reply.screens.shift();
      reply.screens.push({ name: 'People', destination: 'People', entities: ['Loan'] });
      (reply.entities[1]!.fields as unknown[]).push({ name: 'fee', kind: 'int', required: false });
    });
    const failing = () => {
      throw new Error('push refused');
    };
    await expect(
      run({
        change,
        commit: failing,
        modelCall: replying({
          files: [
            { path: PEOPLE_PAGE, content: 'export default 1;\n' },
            { path: LOANS_PAGE, content: 'export default 2;\n' },
          ],
          messages: { en: {}, zh: {} },
        }),
      }),
    ).rejects.toMatchObject({ code: 'write_failed' });
    expect(git(app.dir, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(app.dir, EQUIPMENT_PAGE))).toBe(true);
  });

  it('passes a write error of its own kind through after restoring', async () => {
    app = await builtApp();
    const { GenerationWriteError } = await import('../../../src/generation/write/errors.js');
    const failing = () => {
      throw new GenerationWriteError('push_failed' as never, 'The push was refused.');
    };
    await expect(run({ commit: failing })).rejects.toMatchObject({
      reason: 'The push was refused.',
    });
    expect(git(app.dir, 'status', '--porcelain')).toBe('');
  });

  it('refuses a copy whose catalogue or schema folder cannot be read', async () => {
    app = await builtApp();
    git(app.dir, 'rm', '-q', 'messages/zh.json');
    await expect(run()).rejects.toMatchObject({ code: 'repository_unreadable' });
    git(app.dir, 'rm', '-rq', 'prisma/migrations');
    writeFileSync(join(app.dir, 'messages/zh.json'), '{}\n');
    await expect(run()).rejects.toMatchObject({ code: 'repository_unreadable' });
  });
});

describe('domainFiles', () => {
  it('lists the schema first, then the domain trees, and skips what does not fit the budget', async () => {
    app = await builtApp();
    writeFileSync(join(app.dir, 'features/huge.ts'), 'x'.repeat(CURRENT_FILES_BUDGET));
    const files = domainFiles(app.dir, 'SCHEMA');
    expect(Object.keys(files)[0]).toBe('prisma/schema/domain.prisma');
    expect(files['prisma/schema/domain.prisma']).toBe('SCHEMA');
    expect(Object.keys(files)).toContain(LOANS_PAGE);
    expect(Object.keys(files)).toContain('features/loans/actions.ts');
    expect(Object.keys(files)).not.toContain('features/huge.ts');
    expect(Object.keys(files).some((path) => path.startsWith('app/api/domain'))).toBe(false);
  });
});

describe('changeCommitMessage', () => {
  it('is one conventional line naming the change', () => {
    expect(changeCommitMessage('Add a fee\n to each\tloan.')).toBe('feat: Add a fee to each loan.');
  });

  it('caps the line at 72 characters', () => {
    const message = changeCommitMessage('word '.repeat(40));
    expect(message.length).toBeLessThanOrEqual(72);
    expect(message.endsWith('…')).toBe(true);
  });

  it('clears a word the product does not use, and falls back when nothing is left', () => {
    const word = ['proto', 'type'].join('');
    expect(changeCommitMessage(`Make the ${word} page blue`)).toBe('feat: Make the page blue');
    expect(changeCommitMessage(` ${word} \n`)).toBe('feat: change the app');
  });
});
