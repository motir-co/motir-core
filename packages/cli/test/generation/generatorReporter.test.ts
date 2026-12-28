import { describe, expect, it, vi } from 'vitest';
import { createGeneratorReporter } from '../../src/generation/generatorReporter.js';

const URL = 'https://app.test/api/generation-jobs/j1/report';

function setup(answer: Response | Error) {
  const fetchStub = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const reporter = createGeneratorReporter({
    reportUrl: URL,
    reportToken: 'ws.secret',
    fetch: fetchStub as unknown as typeof fetch,
  });
  return { fetchStub, reporter };
}
const bodyOf = (stub: ReturnType<typeof setup>['fetchStub']) =>
  JSON.parse((stub.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);

describe('the generator reporter', () => {
  it('posts a stage report as JSON with the report token as a bearer credential', async () => {
    const { fetchStub, reporter } = setup(new Response('{}', { status: 200 }));
    expect(await reporter.postStage('designing_domain')).toEqual({
      ok: true,
      status: 200,
      detail: '',
    });
    const [url, init] = fetchStub.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer ws.secret',
    });
    expect(bodyOf(fetchStub)).toEqual({ kind: 'stage', stage: 'designing_domain' });
  });

  it('posts the refused paths exactly as given', async () => {
    const { fetchStub, reporter } = setup(new Response('{}', { status: 200 }));
    await reporter.postRefusedPaths(['b/x.ts', 'a/y.ts']);
    expect(bodyOf(fetchStub)).toEqual({ kind: 'refused_paths', paths: ['b/x.ts', 'a/y.ts'] });
  });

  it('posts each result outcome with its fields', async () => {
    const { fetchStub, reporter } = setup(new Response('{}', { status: 200 }));
    await reporter.postResult({ outcome: 'no_credit', reason: 'spent' });
    expect(bodyOf(fetchStub)).toEqual({ kind: 'result', outcome: 'no_credit', reason: 'spent' });
    const second = setup(new Response('{}', { status: 200 }));
    await second.reporter.postResult({
      outcome: 'succeeded',
      useCase: 'mvp',
      commitSha: 'abc',
      entities: [{ id: 'entity-a', name: 'A', filePath: 'x' }],
      screens: [],
      hasMultipleDestinations: true,
    });
    expect(bodyOf(second.fetchStub)).toMatchObject({
      kind: 'result',
      outcome: 'succeeded',
      useCase: 'mvp',
      commitSha: 'abc',
      hasMultipleDestinations: true,
    });
  });

  it('answers not-ok, with the status, on a non-2xx answer', async () => {
    const { reporter } = setup(new Response('no', { status: 409 }));
    expect(await reporter.postStage('writing_schema')).toEqual({
      ok: false,
      status: 409,
      detail: 'the job answered 409 to the stage report',
    });
  });

  it('answers not-ok, without a status, when the request cannot be sent, and never leaks the token', async () => {
    const { reporter } = setup(new Error('connect refused'));
    const answer = await reporter.postResult({ outcome: 'failed', reason: 'x' });
    expect(answer).toEqual({
      ok: false,
      status: null,
      detail: 'the result report could not be sent: connect refused',
    });
    expect(JSON.stringify(answer)).not.toContain('secret');
  });

  it('uses the global fetch when none is injected', async () => {
    const original = globalThis.fetch;
    const stub = vi.fn(async () => new Response('{}', { status: 200 }));
    globalThis.fetch = stub as unknown as typeof fetch;
    try {
      const reporter = createGeneratorReporter({ reportUrl: URL, reportToken: 't' });
      expect((await reporter.postStage('writing_screens')).ok).toBe(true);
      expect(stub).toHaveBeenCalledOnce();
    } finally {
      globalThis.fetch = original;
    }
  });

  it('posts a change stage in the same payload shape as a first-build stage', async () => {
    const { fetchStub, reporter } = setup(new Response('{}', { status: 200 }));
    expect((await reporter.postStage('change_entities_schema')).ok).toBe(true);
    expect(bodyOf(fetchStub)).toEqual({ kind: 'stage', stage: 'change_entities_schema' });
  });
});
