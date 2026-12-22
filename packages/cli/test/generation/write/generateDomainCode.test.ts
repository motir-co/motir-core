import { describe, expect, it, vi } from 'vitest';
import { DomainDesignError } from '../../../src/generation/domainDesignErrors.js';
import { parseDomainPlan } from '../../../src/generation/domainPlan.js';
import type { GatewayModelCall } from '../../../src/generation/gatewayModel.js';
import { GenerationWriteError } from '../../../src/generation/write/errors.js';
import {
  composeWriteMessage,
  generateDomainCode,
  hasBannedWord,
  parseGeneratedCode,
} from '../../../src/generation/write/generateDomainCode.js';
import { asText, validReply } from '../fixtures/domainReplies.js';
import { internalToolPacks } from '../fixtures/packSets.js';
import { validCodeReply } from './fixtures/writeReplies.js';

const plan = parseDomainPlan(asText(validReply), 'internal_tool');
const reply = (mutate: (r: ReturnType<typeof validCodeReply>) => unknown = (r) => r): string =>
  JSON.stringify(mutate(validCodeReply(plan)));

const failure = (text: string): GenerationWriteError => {
  try {
    parseGeneratedCode(text, plan);
  } catch (error) {
    return error as GenerationWriteError;
  }
  throw new Error('expected a failure');
};

const input = (modelCall: GatewayModelCall) => ({
  instructions: 'Build the app.',
  plan,
  packs: internalToolPacks,
  currentFiles: { 'prisma/schema/domain.prisma': '// empty' },
  gatewayBaseUrl: 'https://gateway.test',
  gatewayToken: 'tok',
  modelCall,
});

describe('parseGeneratedCode', () => {
  it('returns the files and the message keys of a complete reply', () => {
    const code = parseGeneratedCode(reply(), plan);
    expect(code.files.map((f) => f.path)).toContain(
      'app/(authed)/(domain)/equipment-list/page.tsx',
    );
    expect(code.messages.en['domain.loans.title']).toBe('Loans');
  });

  it('accepts a fenced reply and normalises ./ prefixes', () => {
    const fenced =
      '```json\n' +
      reply((r) => ({ ...r, files: r.files.map((f) => ({ ...f, path: `./${f.path}` })) })) +
      '\n```';
    expect(parseGeneratedCode(fenced, plan).files[0]?.path.startsWith('app/')).toBe(true);
  });

  it.each([
    ['not JSON', 'Sure!', 'reply_invalid'],
    ['a JSON array', '[]', 'reply_invalid'],
    ['no files list', reply((r) => ({ ...r, files: undefined })), 'reply_invalid'],
    [
      'a file without content',
      reply((r) => ({ ...r, files: [{ path: 'a.ts' }] })),
      'reply_invalid',
    ],
    [
      'an empty path',
      reply((r) => ({ ...r, files: [{ path: ' ', content: 'x' }] })),
      'reply_invalid',
    ],
    [
      'a duplicate path',
      reply((r) => ({ ...r, files: [...r.files, r.files[0]] })),
      'reply_invalid',
    ],
    [
      'a test file',
      reply((r) => ({
        ...r,
        files: [...r.files, { path: 'features/loans/a.test.ts', content: 'x' }],
      })),
      'reply_invalid',
    ],
    [
      'a tests directory',
      reply((r) => ({ ...r, files: [...r.files, { path: 'tests/a.ts', content: 'x' }] })),
      'reply_invalid',
    ],
    [
      'a schema file',
      reply((r) => ({
        ...r,
        files: [...r.files, { path: 'prisma/schema/domain.prisma', content: 'x' }],
      })),
      'reply_invalid',
    ],
    [
      'a migration',
      reply((r) => ({
        ...r,
        files: [...r.files, { path: 'prisma/migrations/1/migration.sql', content: 'x' }],
      })),
      'reply_invalid',
    ],
    [
      'a provider key',
      reply((r) => ({
        ...r,
        files: [...r.files, { path: 'features/k.ts', content: 'process.env.OPENAI_API_KEY' }],
      })),
      'reply_invalid',
    ],
    [
      'a direct provider call',
      reply((r) => ({
        ...r,
        files: [
          ...r.files,
          { path: 'features/k.ts', content: "fetch('https://api.openai.com/v1')" },
        ],
      })),
      'reply_invalid',
    ],
    ['no messages', reply((r) => ({ ...r, messages: undefined })), 'reply_invalid'],
    ['no zh catalogue', reply((r) => ({ ...r, messages: { en: r.messages.en } })), 'reply_invalid'],
    [
      'a key outside domain',
      reply((r) => ({ ...r, messages: { en: { 'common.x': 'a' }, zh: { 'common.x': 'b' } } })),
      'reply_invalid',
    ],
    [
      'a non-text message',
      reply((r) => ({ ...r, messages: { en: { 'domain.a': 1 }, zh: { 'domain.a': 'b' } } })),
      'reply_invalid',
    ],
    [
      'unequal key sets',
      reply((r) => ({
        ...r,
        messages: { en: { 'domain.a': 'a', 'domain.b': 'b' }, zh: { 'domain.a': 'a' } },
      })),
      'reply_invalid',
    ],
    [
      'extra zh key',
      reply((r) => ({
        ...r,
        messages: { en: { 'domain.a': 'a' }, zh: { 'domain.a': 'a', 'domain.c': 'c' } },
      })),
      'reply_invalid',
    ],
    [
      'a missing screen page',
      reply((r) => ({ ...r, files: r.files.filter((f) => !f.path.includes('loans')) })),
      'reply_incomplete',
    ],
    ['an unimplemented action', reply((r) => ({ ...r, actions: [] })), 'reply_incomplete'],
    [
      'an action naming a file not written',
      reply((r) => ({ ...r, actions: r.actions.map((a) => ({ ...a, files: ['nope.ts'] })) })),
      'reply_incomplete',
    ],
    [
      'an AI action without the gateway client',
      reply((r) => ({
        ...r,
        actions: r.actions.map((a) => ({ ...a, files: ['features/loans/actions.ts'] })),
      })),
      'reply_incomplete',
    ],
    [
      'a banned word in a path',
      reply((r) => ({
        ...r,
        files: [...r.files, { path: `features/${['proto', 'type'].join('')}.ts`, content: 'x' }],
      })),
      'banned_word',
    ],
    [
      'a banned word in content',
      reply((r) => ({
        ...r,
        files: [
          ...r.files,
          { path: 'features/a.ts', content: `// ${String.fromCharCode(0x539f, 0x578b)}` },
        ],
      })),
      'banned_word',
    ],
    [
      'a banned word in a message',
      reply((r) => ({
        ...r,
        messages: { en: { 'domain.a': ['Proto', 'type'].join('') }, zh: { 'domain.a': 'b' } },
      })),
      'banned_word',
    ],
    [
      'a banned word in a message key',
      reply((r) => ({
        ...r,
        messages: {
          en: { [`domain.${['proto', 'type'].join('')}`]: 'a' },
          zh: { [`domain.${['proto', 'type'].join('')}`]: 'b' },
        },
      })),
      'banned_word',
    ],
  ])('refuses %s', (_name, text, code) => {
    expect(failure(text).code).toBe(code);
  });

  it('ignores malformed action entries when reading which files implement an action', () => {
    const text = reply((r) => ({
      ...r,
      actions: [
        ...r.actions,
        'junk',
        { id: 5 },
        { id: 'x', files: [1, 'features/loans/actions.ts'] },
      ],
    }));
    expect(parseGeneratedCode(text, plan).files.length).toBeGreaterThan(0);
  });

  it('keeps the parse failure as the cause', () => {
    expect(failure('{bad').cause).toBeInstanceOf(SyntaxError);
  });
});

describe('hasBannedWord', () => {
  it('is case-insensitive and false for clean text', () => {
    expect(hasBannedWord(['PROTO', 'TYPE'].join(''))).toBe(true);
    expect(hasBannedWord('A loan tracker')).toBe(false);
  });
});

describe('composeWriteMessage', () => {
  it('carries the brief, the plan, the screen paths and the current files', () => {
    const message = composeWriteMessage(input(vi.fn()));
    expect(message).toContain('Build the app.');
    expect(message).toContain('app/(authed)/(domain)/loans/page.tsx');
    expect(message).toContain('"prisma/schema/domain.prisma"');
    expect(message).toContain('"id": "action-lend-item"');
  });
});

describe('generateDomainCode', () => {
  it('makes ONE call with the packs verbatim as the system message', async () => {
    const call = vi
      .fn<GatewayModelCall>()
      .mockResolvedValue({ outcome: 'reply', content: reply() });
    const result = await generateDomainCode(input(call));
    expect(result.outcome).toBe('generated');
    expect(call).toHaveBeenCalledTimes(1);
    const request = call.mock.calls[0]![0];
    for (const pack of internalToolPacks) expect(request.system).toContain(pack.text.trim());
    expect(request.baseUrl).toBe('https://gateway.test');
  });

  it('passes a no-credit answer through', async () => {
    const call = vi
      .fn<GatewayModelCall>()
      .mockResolvedValue({ outcome: 'no_credit', reason: 'Out of credit.' });
    expect(await generateDomainCode(input(call))).toEqual({
      outcome: 'no_credit',
      reason: 'Out of credit.',
    });
  });

  it('turns a gateway failure into gateway_failed', async () => {
    const call = vi
      .fn<GatewayModelCall>()
      .mockRejectedValue(new DomainDesignError('gateway_unavailable', 'down'));
    await expect(generateDomainCode(input(call))).rejects.toMatchObject({
      code: 'gateway_failed',
      reason: 'down',
    });
  });

  it('rethrows an error that is not a gateway failure', async () => {
    const call = vi.fn<GatewayModelCall>().mockRejectedValue(new RangeError('boom'));
    await expect(generateDomainCode(input(call))).rejects.toBeInstanceOf(RangeError);
  });
});
