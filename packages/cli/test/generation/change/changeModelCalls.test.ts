import { describe, expect, it, vi } from 'vitest';
import {
  composeChangeDesignMessage,
  designChange,
  type DesignChangeInput,
} from '../../../src/generation/change/designChange.js';
import {
  composeChangeWriteMessage,
  generateChangeCode,
  newScreens,
  parseChangeCode,
  type GenerateChangeCodeInput,
} from '../../../src/generation/change/generateChangeCode.js';
import { DomainDesignError } from '../../../src/generation/domainDesignErrors.js';
import type { GatewayModelCall } from '../../../src/generation/gatewayModel.js';
import { renderSchemaChange } from '../../../src/generation/change/changeSchema.js';
import {
  builtCurrent,
  builtManifest,
  builtSchema,
  CHANGED_AT,
  changeReply,
  reconciled,
} from './fixtures/builtApp.js';

const replying = (content: string): GatewayModelCall =>
  vi.fn<GatewayModelCall>().mockResolvedValue({ outcome: 'reply', content });
const noCredit = (): GatewayModelCall =>
  vi.fn<GatewayModelCall>().mockResolvedValue({ outcome: 'no_credit', reason: 'Out.' });

describe('designChange', () => {
  const input = (overrides: Partial<DesignChangeInput> = {}): DesignChangeInput => ({
    changeText: 'Add a fee to each loan.',
    manifest: builtManifest,
    hostingUseCase: 'internal_tool',
    packs: [],
    allowedPaths: ['features/**', 'app/(authed)/(domain)/**'],
    currentSchema: builtSchema,
    gatewayBaseUrl: 'https://gw.test',
    gatewayToken: 'tok',
    modelCall: replying(changeReply(() => undefined)),
    ...overrides,
  });

  it('asks ONE model call with the change, the stored manifest, the schema and the allowed paths', async () => {
    const modelCall = replying(changeReply(() => undefined));
    const result = await designChange(input({ modelCall }));
    expect(result.outcome).toBe('designed');
    expect(modelCall).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(modelCall).mock.calls[0]![0];
    expect(sent.baseUrl).toBe('https://gw.test');
    expect(sent.token).toBe('tok');
    expect(sent.user).toContain('Add a fee to each loan.');
    expect(sent.user).toContain('"id": "entity-loan"');
    expect(sent.user).toContain('"id": "screen-loans"');
    expect(sent.user).toContain('model Loan {');
    expect(sent.user).toContain('features/**\napp/(authed)/(domain)/**');
    expect(sent.user).toContain('"manifestId"');
  });

  it('says so when the copy has no schema yet', () => {
    expect(composeChangeDesignMessage(input({ currentSchema: ' \n' }))).toContain(
      'Its domain schema as it stands:\n(empty)',
    );
  });

  it('names a field an earlier change removed, so an unrelated change does not list it', () => {
    const removed = renderSchemaChange(
      reconciled((reply) => void (reply.entities[0]!.fields as unknown[]).pop()),
      builtCurrent,
      CHANGED_AT,
    );
    const said = 'Fields that are no longer part of the app.';
    const later = composeChangeDesignMessage(input({ currentSchema: removed.schema }));
    expect(later).toContain(said);
    expect(later).toContain(
      JSON.stringify([{ entity: 'Equipment Item', field: 'notes' }], null, 2),
    );
    const never = composeChangeDesignMessage(input());
    expect(never.slice(never.indexOf(said)).split('\n')[1]).toBe('[]');
  });

  it('returns no_credit as the gateway reported it', async () => {
    expect(await designChange(input({ modelCall: noCredit() }))).toEqual({
      outcome: 'no_credit',
      reason: 'Out.',
    });
  });

  it.each([
    ['a blank change', { changeText: '  ' }, 'invalid_input'],
    ['a blank gateway address', { gatewayBaseUrl: ' ' }, 'gateway_not_configured'],
    ['a blank token', { gatewayToken: '' }, 'gateway_not_configured'],
  ])('refuses %s before any call', async (_label, overrides, code) => {
    const modelCall = replying('{}');
    await expect(designChange(input({ ...overrides, modelCall }))).rejects.toMatchObject({ code });
    expect(modelCall).not.toHaveBeenCalled();
  });

  it('refuses a reply that is not the domain shape', async () => {
    await expect(designChange(input({ modelCall: replying('Sure!') }))).rejects.toMatchObject({
      code: 'invalid_reply',
    });
  });

  it('falls back to the real gateway call when none is given', async () => {
    const fetchStub = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    await expect(designChange(input({ modelCall: undefined }))).rejects.toBeInstanceOf(
      DomainDesignError,
    );
    fetchStub.mockRestore();
  });
});

describe('generateChangeCode', () => {
  const withPeople = reconciled((reply) => {
    reply.entities.push({
      name: 'Person',
      fields: [{ name: 'name', kind: 'string', required: true }],
    });
    reply.screens.shift();
    reply.screens.push({ name: 'People', destination: 'People', entities: ['Person'] });
  });
  const PAGE = 'app/(authed)/(domain)/people/page.tsx';
  const good = JSON.stringify({
    files: [{ path: PAGE, content: 'export default function Page() { return null; }\n' }],
    messages: { en: { 'domain.people.title': 'People' }, zh: { 'domain.people.title': '人员' } },
  });
  const input = (overrides: Partial<GenerateChangeCodeInput> = {}): GenerateChangeCodeInput => ({
    changeText: 'Add people.',
    change: withPeople,
    schemaChange: renderSchemaChange(overrides.change ?? withPeople, builtCurrent, CHANGED_AT),
    packs: [],
    allowedPaths: ['features/**'],
    currentFiles: { 'features/loans/actions.ts': 'export const lend = 1;\n' },
    gatewayBaseUrl: 'https://gw.test',
    gatewayToken: 'tok',
    modelCall: replying(good),
    ...overrides,
  });

  it('names only the screens the manifest did not hold as new', () => {
    expect(newScreens(withPeople).map((screen) => screen.id)).toEqual(['screen-people']);
    expect(newScreens(reconciled(() => undefined))).toEqual([]);
  });

  it('shows the model the change, the resulting domain, what is removed and the files as they stand', () => {
    const message = composeChangeWriteMessage(input());
    expect(message).toContain('Change asked for:\nAdd people.');
    expect(message).toContain(`"path": "${PAGE}",\n    "new": true`);
    expect(message).toContain('"path": "app/(authed)/(domain)/loans/page.tsx",\n    "new": false');
    expect(message).toContain('app/(authed)/(domain)/equipment-list/page.tsx');
    expect(message).toContain('export const lend = 1;');
  });

  it('names a removed entity so nothing still uses it', () => {
    const change = reconciled((reply) => {
      reply.entities.shift();
      (reply.entities[0]!.fields as unknown[]).shift();
      reply.screens[0]!.entities = ['Loan'];
      reply.screens[1]!.entities = ['Loan'];
    });
    expect(composeChangeWriteMessage(input({ change }))).toContain(
      '"entities": [\n    "Equipment Item"\n  ]',
    );
  });

  it('shows each field as the schema will hold it, and names the retired and the relaxed ones', () => {
    const change = reconciled((reply) => {
      const fields = reply.entities[0]!.fields as Record<string, unknown>[];
      fields.shift();
      fields.push({ name: 'phone', kind: 'string', required: true });
      (reply.entities[1]!.fields as Record<string, unknown>[])[1]!.required = false;
    });
    const message = composeChangeWriteMessage(input({ change }));
    // Asked for as required, and shown as the nullable column it really is.
    expect(message).toContain(
      '"name": "phone",\n          "kind": "string",\n          "required": false',
    );
    expect(message).toContain(
      'never read or write them:\n[\n  {\n    "entity": "Equipment Item",\n    "field": "name"\n  }\n]',
    );
    expect(message).toContain(
      'must allow that:\n[\n  {\n    "entity": "Loan",\n    "field": "borrower"\n  }\n]',
    );
  });

  it('returns the validated files and message keys', async () => {
    const result = await generateChangeCode(input());
    expect(result).toEqual({
      outcome: 'generated',
      code: {
        files: [{ path: PAGE, content: 'export default function Page() { return null; }\n' }],
        messages: {
          en: { 'domain.people.title': 'People' },
          zh: { 'domain.people.title': '人员' },
        },
      },
    });
  });

  it('returns no_credit as the gateway reported it', async () => {
    expect(await generateChangeCode(input({ modelCall: noCredit() }))).toEqual({
      outcome: 'no_credit',
      reason: 'Out.',
    });
  });

  it.each([
    ['text that is not JSON', 'Sure!', 'reply_invalid'],
    ['a JSON list', '[]', 'reply_invalid'],
    [
      'no page for a new screen',
      JSON.stringify({ files: [], messages: { en: {}, zh: {} } }),
      'reply_incomplete',
    ],
    [
      'a schema path',
      JSON.stringify({
        files: [
          { path: PAGE, content: 'x' },
          { path: 'prisma/schema/domain.prisma', content: 'x' },
        ],
        messages: { en: {}, zh: {} },
      }),
      'reply_invalid',
    ],
  ])('refuses %s', (_label, reply, code) => {
    expect(() => parseChangeCode(reply, withPeople)).toThrowError(
      expect.objectContaining({ code }),
    );
  });

  it('asks for no page when the change adds no screen', () => {
    const code = parseChangeCode(
      JSON.stringify({ files: [], messages: { en: {}, zh: {} } }),
      reconciled(() => undefined),
    );
    expect(code.files).toEqual([]);
  });

  it('reports a gateway failure as a write failure and passes any other error through', async () => {
    const failing = vi
      .fn<GatewayModelCall>()
      .mockRejectedValue(new DomainDesignError('gateway_unavailable', 'The gateway is down.'));
    await expect(generateChangeCode(input({ modelCall: failing }))).rejects.toMatchObject({
      code: 'gateway_failed',
      reason: 'The gateway is down.',
    });
    const broken = vi.fn<GatewayModelCall>().mockRejectedValue(new TypeError('boom'));
    await expect(generateChangeCode(input({ modelCall: broken }))).rejects.toBeInstanceOf(
      TypeError,
    );
  });

  it('falls back to the real gateway call when none is given', async () => {
    const fetchStub = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    await expect(generateChangeCode(input({ modelCall: undefined }))).rejects.toMatchObject({
      code: 'gateway_failed',
    });
    fetchStub.mockRestore();
  });
});
