import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  composeSystemMessage,
  composeUserMessage,
  designDomain,
} from '../../src/generation/domainDesign.js';
import { DomainDesignError } from '../../src/generation/domainDesignErrors.js';
import {
  CHAT_COMPLETIONS_PATH,
  MODELS_PATH,
  createGatewayModelCall,
  type GatewayModelCall,
} from '../../src/generation/gatewayModel.js';
import { WORKED_IDEA, asText, validReply } from './fixtures/domainReplies.js';
import * as gateway from './fixtures/gatewayResponses.js';
import { internalToolPacks, mvpPacks } from './fixtures/packSets.js';

const BANNED_ENGLISH = ['proto', 'type'].join('');
const BANNED_CHINESE = String.fromCharCode(0x539f, 0x578b);
const BASE = 'https://gateway.example/';
const TOKEN = 'per-app-token';

const base = {
  idea: WORKED_IDEA,
  hostingUseCase: 'internal_tool' as const,
  packs: internalToolPacks,
  gatewayBaseUrl: BASE,
  gatewayToken: TOKEN,
};

/** A fetch that answers the models read and then the completion, recording each call. */
function stubFetch(...answers: (Response | (() => Response))[]) {
  const queue = [...answers];
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = queue.shift();
    if (!next) throw new Error('unexpected extra request');
    return typeof next === 'function' ? next() : next;
  });
  return { fetch: impl as unknown as typeof fetch, calls };
}

const call = (fetchImpl: typeof fetch): GatewayModelCall =>
  createGatewayModelCall({ fetch: fetchImpl });

describe('designDomain', () => {
  it('returns the designed plan for the worked idea through the gateway', async () => {
    const { fetch, calls } = stubFetch(
      gateway.modelsList('model-a', 'model-b'),
      gateway.completion(),
    );
    const result = await designDomain({ ...base, modelCall: call(fetch) });
    expect(result.outcome).toBe('designed');
    if (result.outcome !== 'designed') throw new Error('unreachable');
    expect(result.plan.hostingUseCase).toBe('internal_tool');
    expect(result.plan.entities.length).toBeGreaterThanOrEqual(1);
    expect(result.plan.hasMultipleDestinations).toBe(true);
    // One models read and one completion; the model is the first the key allows.
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      `GET https://gateway.example${MODELS_PATH}`,
      `POST https://gateway.example${CHAT_COMPLETIONS_PATH}`,
    ]);
    for (const { init } of calls) {
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    }
    const body = JSON.parse(calls[1]?.init.body as string);
    expect(body.model).toBe('model-a');
    expect(body.stream).toBe(false);
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user']);
  });

  it('composes different system prompts from the two pack sets, each verbatim and nothing else', async () => {
    const seen: string[] = [];
    const modelCall: GatewayModelCall = async ({ system, user }) => {
      seen.push(system);
      expect(user).toContain(`Idea:\n${WORKED_IDEA}`);
      return { outcome: 'reply', content: asText(validReply) };
    };
    await designDomain({ ...base, modelCall });
    await designDomain({ ...base, hostingUseCase: 'mvp', packs: mvpPacks, modelCall });
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen[0]).toBe(composeSystemMessage(internalToolPacks));
    expect(seen[0]).toContain('Keep it plain and editable.');
    expect(seen[1]).toContain('Shortest path to the demonstrable feature.');
    for (const pack of internalToolPacks) expect(seen[0]).toContain(pack.text.trim());
    expect(composeSystemMessage([])).toBe('');
  });

  it('puts the derived use case and the closed vocabularies in the user message', () => {
    const user = composeUserMessage('an idea', 'mvp');
    expect(user).toContain('Hosting use case: mvp');
    expect(user).toContain('string, text, int, float, boolean, date, relation');
    expect(user).toContain('data, ai');
  });

  it('returns the no_credit outcome for the credit refusal, never designed and never throwing', async () => {
    const { fetch } = stubFetch(gateway.modelsList('m'), gateway.outOfCredits());
    const result = await designDomain({ ...base, modelCall: call(fetch) });
    expect(result).toEqual({ outcome: 'no_credit', reason: expect.stringContaining('credit') });
  });

  it('does not model-call or fetch for a blank idea, origin or token', async () => {
    const modelCall = vi.fn();
    for (const [patch, code] of [
      [{ idea: '  ' }, 'invalid_input'],
      [{ gatewayBaseUrl: ' ' }, 'gateway_not_configured'],
      [{ gatewayToken: '' }, 'gateway_not_configured'],
    ] as const) {
      await expect(designDomain({ ...base, ...patch, modelCall })).rejects.toMatchObject({ code });
    }
    expect(modelCall).not.toHaveBeenCalled();
  });

  it('ends with invalid_reply for a reply that does not validate, with no second call', async () => {
    const { fetch, calls } = stubFetch(
      gateway.modelsList('m'),
      gateway.completion('not json at all'),
    );
    await expect(designDomain({ ...base, modelCall: call(fetch) })).rejects.toMatchObject({
      code: 'invalid_reply',
    });
    expect(calls).toHaveLength(2);
  });

  it('defaults the model call to the gateway client', async () => {
    const real = globalThis.fetch;
    const { fetch } = stubFetch(gateway.modelsList('m'), gateway.completion());
    globalThis.fetch = fetch;
    try {
      const result = await designDomain(base);
      expect(result.outcome).toBe('designed');
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('createGatewayModelCall failures', () => {
  const request = { baseUrl: BASE, token: TOKEN, system: 's', user: 'u' };

  it('refuses a blank origin or token before any request', async () => {
    const { fetch, calls } = stubFetch();
    const model = call(fetch);
    await expect(model({ ...request, baseUrl: '   ' })).rejects.toMatchObject({
      code: 'gateway_not_configured',
    });
    await expect(model({ ...request, token: '' })).rejects.toMatchObject({
      code: 'gateway_not_configured',
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['an empty models list', gateway.modelsList()],
    ['a models list with no usable id', new Response(JSON.stringify({ data: [{ id: 3 }, {}] }))],
    ['an unreadable models list', gateway.notJsonOk()],
    ['a models list with no data', new Response('{}')],
  ])('is not configured for %s, and sends no completion', async (_name, models) => {
    const { fetch, calls } = stubFetch(models);
    await expect(call(fetch)(request)).rejects.toMatchObject({ code: 'gateway_not_configured' });
    expect(calls).toHaveLength(1);
  });

  it('is refused by a failing models read, naming the status and any code', async () => {
    const { fetch } = stubFetch(gateway.serviceUnavailable());
    await expect(call(fetch)(request)).rejects.toMatchObject({
      code: 'gateway_refused',
      reason: expect.stringContaining('HTTP 503'),
    });
  });

  it.each([
    ['another 429 code', gateway.otherRateLimit(), /HTTP 429, rate_limit_exceeded/],
    ['a 429 with no readable code', gateway.unreadable429(), /HTTP 429\)/],
    ['a 503', gateway.serviceUnavailable(), /HTTP 503/],
  ])('refuses the completion for %s', async (_name, answer, reason) => {
    const { fetch } = stubFetch(gateway.modelsList('m'), answer);
    const error = await call(fetch)(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainDesignError);
    expect(error).toMatchObject({ code: 'gateway_refused' });
    expect((error as DomainDesignError).reason).toMatch(reason);
  });

  it.each([
    ['a network failure on the models read', [gateway.networkFailure]],
    ['a network failure on the completion', [gateway.modelsList('m'), gateway.networkFailure]],
  ])('is unavailable on %s', async (_name, answers) => {
    const { fetch } = stubFetch(...answers);
    const error = await call(fetch)(request).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'gateway_unavailable',
      reason: expect.stringContaining('fetch failed'),
    });
    expect((error as Error).cause).toBeInstanceOf(TypeError);
  });

  it('is unavailable when a non-error value is thrown', async () => {
    const fetch = (async () => {
      throw 'plain string';
    }) as unknown as typeof globalThis.fetch;
    await expect(call(fetch)(request)).rejects.toMatchObject({
      code: 'gateway_unavailable',
      reason: expect.stringContaining('plain string'),
    });
  });

  it.each([
    ['unreadable', gateway.notJsonOk()],
    ['without choices', new Response('{}')],
    ['with a blank reply', gateway.completion('   ')],
    ['with a non-text reply', gateway.completion(42)],
  ])('refuses a completion that is %s as an invalid reply', async (_name, answer) => {
    const { fetch } = stubFetch(gateway.modelsList('m'), answer);
    await expect(call(fetch)(request)).rejects.toMatchObject({ code: 'invalid_reply' });
  });

  it('applies the request timeout through an abort signal', async () => {
    const { fetch, calls } = stubFetch(gateway.modelsList('m'), gateway.completion());
    await createGatewayModelCall({ fetch, timeoutMs: 5_000 })(request);
    for (const { init } of calls) expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('the design modules', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'generation');
  const files = ['domainPlan.ts', 'domainDesignErrors.ts', 'gatewayModel.ts', 'domainDesign.ts'];

  it.each(files)('%s carries neither banned word', (file) => {
    const source = readFileSync(join(dir, file), 'utf8').toLowerCase();
    expect(source).not.toContain(BANNED_ENGLISH);
    expect(source).not.toContain(BANNED_CHINESE);
  });

  it.each(files)(
    '%s imports no filesystem module, git helper, Motir client or provider key',
    (file) => {
      const source = readFileSync(join(dir, file), 'utf8');
      const imports = source.match(/^import[^;]*from\s+'([^']+)'/gm)?.join('\n') ?? '';
      expect(imports).not.toMatch(/node:fs|from 'fs'|git|client\.js|transport|adapters/);
      expect(source).not.toMatch(/process\.env/);
      expect(source).not.toMatch(/\b(?:gpt|claude|gemini|sonnet|opus|llama)-?[\w.]*\b/i);
    },
  );
});
