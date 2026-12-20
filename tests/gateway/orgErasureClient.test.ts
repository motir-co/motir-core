import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eraseGatewayOrganization, isGatewayConfigured } from '@/lib/gateway/orgErasureClient';
import {
  GatewayOrgErasureConfigError,
  GatewayOrgErasureRefusedError,
  GatewayOrgErasureUnavailableError,
} from '@/lib/gateway/errors';
import { GATEWAY_RUN_KEY_TIMEOUT_MS } from '@/lib/gateway/runKeyClient';

// THE ORGANIZATION ERASURE CLIENT (MOTIR-13062) against motir-gateway's
// `DELETE /api/motir/organizations/:id/data` contract
// (`controller/motir_org_erasure.go`). `fetch` is the seam stubbed here, as the
// key clients' tests do.

const GATEWAY = 'https://gateway.test';
const SECRET = 'org-erasure-secret-of-enough-length-1234';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const ANSWER = {
  coreOrganizationId: 'org_1',
  logRowsScrubbed: 3,
  outboxRowsDeleted: 2,
  keysDeleted: 1,
};

beforeEach(() => {
  vi.stubEnv('MOTIR_GATEWAY_URL', `${GATEWAY}/`);
  vi.stubEnv('MOTIR_ORG_ERASURE_SECRET', SECRET);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the request', () => {
  it('DELETEs the org path with the erasure bearer and reads the counts', async () => {
    const fetchMock = vi.fn(async () => json(ANSWER));
    vi.stubGlobal('fetch', fetchMock);

    await expect(eraseGatewayOrganization('org_1')).resolves.toEqual(ANSWER);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${GATEWAY}/api/motir/organizations/org_1/data`);
    expect(init.method).toBe('DELETE');
    expect(init.headers).toEqual({ Authorization: `Bearer ${SECRET}` });
  });

  it('encodes the org id into the path', async () => {
    const fetchMock = vi.fn(async () => json(ANSWER));
    vi.stubGlobal('fetch', fetchMock);
    await eraseGatewayOrganization('a/b c');
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(
      `${GATEWAY}/api/motir/organizations/a%2Fb%20c/data`,
    );
  });

  it('refuses a blank org before sending anything', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(eraseGatewayOrganization('  ')).rejects.toBeInstanceOf(
      GatewayOrgErasureRefusedError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('configuration', () => {
  it('is configured exactly when MOTIR_GATEWAY_URL is set', () => {
    expect(isGatewayConfigured()).toBe(true);
    vi.stubEnv('MOTIR_GATEWAY_URL', '  ');
    expect(isGatewayConfigured()).toBe(false);
    vi.stubEnv('MOTIR_GATEWAY_URL', '');
    expect(isGatewayConfigured()).toBe(false);
  });

  it.each([
    ['no erasure secret', 'MOTIR_ORG_ERASURE_SECRET'],
    ['no gateway url', 'MOTIR_GATEWAY_URL'],
  ])('%s is a config error and nothing is sent', async (_name, envVar) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv(envVar, '');
    await expect(eraseGatewayOrganization('org_1')).rejects.toBeInstanceOf(
      GatewayOrgErasureConfigError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not use the self-serve or run-key secret', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('MOTIR_ORG_ERASURE_SECRET', '');
    vi.stubEnv('MOTIR_SELFSERVE_KEY_MINT_SECRET', SECRET);
    vi.stubEnv('MOTIR_RUN_KEY_MINT_SECRET', SECRET);
    await expect(eraseGatewayOrganization('org_1')).rejects.toBeInstanceOf(
      GatewayOrgErasureConfigError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('what the gateway answers', () => {
  it.each([
    [401, 'org_erasure_unauthorized'],
    [409, 'org_usage_undelivered'],
    [400, 'invalid_org_erasure_request'],
    [503, 'org_erasure_not_configured'],
  ])('a %i with its own JSON refusal is a REFUSAL carrying %s', async (status, code) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: { code, message: 'no' } }, status)),
    );
    await expect(eraseGatewayOrganization('org_1')).rejects.toMatchObject({
      constructor: GatewayOrgErasureRefusedError,
      status,
      code,
      message: 'no',
    });
  });

  it('a 4xx that is not JSON is a refusal coded unknown', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 404, statusText: 'Not Found' })),
    );
    await expect(eraseGatewayOrganization('org_1')).rejects.toMatchObject({
      status: 404,
      code: 'unknown',
      message: 'Not Found',
    });
  });

  it.each([
    [
      'a 500',
      new Response(JSON.stringify({ error: { code: 'org_erasure_failed', message: 'x' } }), {
        status: 500,
      }),
    ],
    ['a 503 with no JSON refusal', new Response('<html>', { status: 503 })],
  ])('%s is UNAVAILABLE (retry may help)', async (_n, response) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );
    await expect(eraseGatewayOrganization('org_1')).rejects.toBeInstanceOf(
      GatewayOrgErasureUnavailableError,
    );
  });

  it.each([
    ['no JSON body', () => new Response('ok', { status: 200 })],
    ['an array body', () => json([1])],
    ['a body without the counts', () => json({ coreOrganizationId: 'org_1' })],
  ])('a 200 with %s is UNAVAILABLE, so the step is not marked done', async (_n, make) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => make()),
    );
    await expect(eraseGatewayOrganization('org_1')).rejects.toBeInstanceOf(
      GatewayOrgErasureUnavailableError,
    );
  });

  it('a network failure is UNAVAILABLE, and so is a stalled gateway after the deadline', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNRESET');
      }),
    );
    await expect(eraseGatewayOrganization('org_1')).rejects.toThrow('ECONNRESET');

    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    const pending = eraseGatewayOrganization('org_1');
    const assertion = expect(pending).rejects.toBeInstanceOf(GatewayOrgErasureUnavailableError);
    await vi.advanceTimersByTimeAsync(GATEWAY_RUN_KEY_TIMEOUT_MS + 1);
    await assertion;
  });

  it('a thrown non-Error is carried as text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw 'boom';
      }),
    );
    await expect(eraseGatewayOrganization('org_1')).rejects.toThrow('boom');
  });
});
