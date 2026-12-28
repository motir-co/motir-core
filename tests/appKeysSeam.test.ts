import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { GatewayAppKeyRefusedError } from '@/lib/gateway/errors';
import {
  MOTIR_APP_KEY_MINT_SECRET_ENV_VAR,
  liftGatewayAppKeyQuota,
  mintGatewayAppKey,
  readGatewayAppKeyRunDebit,
  readGatewayAppKeySpend,
  revokeGatewayAppKey,
  revokeGatewayAppKeysForProject,
} from '@/lib/gateway/appKeyClient';

// THE GATEWAY APP-KEY SEAM (MOTIR-13214): the control-file-backed mock of the
// gateway's tenant-app key API, driven with plain fetch for the wire shapes and
// through the real key client for the typed refusals.

const GW = 'http://motir-gateway.app-keys-seam.test';
const SECRET = 'app-keys-seam-test-secret';
const KEYS = '/api/motir/app-keys';

let dir: string;
let controlPath: string;
let journalPath: string;
let agent: MockAgent;

const { installAppKeysBoundaryMock, readAppKeysControl } = await import('@/lib/test-app-keys-mock');
const helper = await import('./e2e/_helpers/app-keys-seam');

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'motir-app-keys-seam-'));
  controlPath = join(dir, 'control.json');
  journalPath = join(dir, 'journal.jsonl');
  vi.stubEnv('MOTIR_GATEWAY_URL', GW);
  vi.stubEnv(MOTIR_APP_KEY_MINT_SECRET_ENV_VAR, SECRET);
  vi.stubEnv('MOTIR_APP_KEYS_CONTROL_PATH', controlPath);
  vi.stubEnv('MOTIR_APP_KEYS_JOURNAL_PATH', journalPath);
  agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  installAppKeysBoundaryMock(agent);
});

beforeEach(() => {
  vi.stubEnv(MOTIR_APP_KEY_MINT_SECRET_ENV_VAR, SECRET);
  vi.stubEnv('MOTIR_APP_KEYS_JOURNAL_PATH', journalPath);
  rmSync(controlPath, { force: true });
  helper.resetAppKeysJournal();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await agent.close();
  rmSync(dir, { recursive: true, force: true });
});

const gw = (method: string, path: string, body?: unknown, bearer: string | null = SECRET) =>
  fetch(`${GW}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const mintBody = (projectRef = 'proj_a', coreOrganizationId = 'org_a') => ({
  projectRef,
  coreOrganizationId,
  expiresAt: 1_900_000_000,
  quota: 500_000,
  models: ['m1'],
});
const mint = (projectRef?: string) => gw('POST', KEYS, mintBody(projectRef));
const clientInput = (projectRef = 'proj_a') => ({
  projectRef,
  coreOrganizationId: 'org_a',
  expiresAt: new Date(1_900_000_000_000),
  quota: 500_000,
  models: ['m1'],
});

describe('mint', () => {
  it('answers 201 with the key, a positive keyId, the echoes and the app lane', async () => {
    const res = await mint();
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.key).toMatch(/^sk-[0-9a-f]+$/);
    expect(Number.isInteger(body.keyId) && body.keyId > 0).toBe(true);
    expect(body).toMatchObject({
      projectRef: 'proj_a',
      coreOrganizationId: 'org_a',
      expiresAt: 1_900_000_000,
      lane: 'app',
    });
  });

  it('a second mint is a different key with a higher keyId, both in the ledger', async () => {
    const a = await (await mint()).json();
    const b = await (await mint()).json();
    expect(b.key).not.toBe(a.key);
    expect(b.keyId).toBeGreaterThan(a.keyId);
    expect(readAppKeysControl().minted?.map((k) => k.keyId)).toEqual([a.keyId, b.keyId]);
  });

  it('refuses a missing or wrong bearer with 401 app_key_unauthorized and mints nothing', async () => {
    for (const bearer of [null, 'nope']) {
      const res = await gw('POST', KEYS, mintBody(), bearer);
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe('app_key_unauthorized');
    }
    expect(readAppKeysControl().minted ?? []).toEqual([]);
  });

  it('answers 503 with a JSON error code when the seam has no secret', async () => {
    vi.stubEnv(MOTIR_APP_KEY_MINT_SECRET_ENV_VAR, '');
    const res = await gw('POST', KEYS, mintBody(), SECRET);
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('app_keys_not_configured');
    expect(readAppKeysControl().minted ?? []).toEqual([]);
  });

  it('refuses a blank projectRef or coreOrganizationId with 400 app_key_not_minted', async () => {
    for (const body of [mintBody(' '), mintBody('proj_a', '')]) {
      const res = await gw('POST', KEYS, body);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('app_key_not_minted');
    }
    expect((await gw('POST', KEYS)).status).toBe(400);
    expect(readAppKeysControl().minted ?? []).toEqual([]);
  });

  it('the refusal switch answers 409 app_key_not_minted, lands in the client, and clears with no restart', async () => {
    helper.refuseAppKeyMint();
    const res = await mint();
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('app_key_not_minted');
    const err = await mintGatewayAppKey(clientInput()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayAppKeyRefusedError);
    expect(err).toMatchObject({ status: 409, code: 'app_key_not_minted' });
    expect(readAppKeysControl().minted ?? []).toEqual([]);

    helper.clearAppKeyMintRefusal();
    const ok = await mintGatewayAppKey(clientInput());
    expect(ok.keyId).toBeGreaterThan(0);
    expect(ok.lane).toBe('app');
  });

  it('an absent or unreadable control file refuses nothing', async () => {
    expect((await mint()).status).toBe(201);
    writeFileSync(controlPath, '{not json');
    expect((await mint()).status).toBe(201);
    writeFileSync(controlPath, '[1]');
    expect((await mint()).status).toBe(201);
  });
});

describe('revoke one key', () => {
  it('is 1 the first time, 0 on the repeat, and 0 for an id never minted', async () => {
    const { keyId } = await (await mint()).json();
    const first = await gw('DELETE', `${KEYS}/${keyId}`);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ keyId, revoked: 1 });
    expect(await (await gw('DELETE', `${KEYS}/${keyId}`)).json()).toEqual({ keyId, revoked: 0 });
    expect(await (await gw('DELETE', `${KEYS}/999`)).json()).toEqual({ keyId: 999, revoked: 0 });
  });

  it('is refused for a bad id and through the real client reports the count', async () => {
    expect((await gw('DELETE', `${KEYS}/abc`)).status).toBe(400);
    const minted = await mintGatewayAppKey(clientInput());
    expect(await revokeGatewayAppKey(minted.keyId)).toEqual({ keyId: minted.keyId, revoked: 1 });
    expect(await revokeGatewayAppKey(minted.keyId)).toEqual({ keyId: minted.keyId, revoked: 0 });
  });
});

// Lifting a key's quota ceiling in place (MOTIR-13555).
describe('lift one key’s ceiling', () => {
  const lift = (id: number | string, bearer: string | null = SECRET) =>
    gw('POST', `${KEYS}/${id}/unlimited`, undefined, bearer);

  it('is 1 the first time, 0 on the repeat, and 0 for an unknown or a revoked key', async () => {
    const { keyId } = await (await mint()).json();
    const first = await lift(keyId);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ keyId, updated: 1 });
    expect(await (await lift(keyId)).json()).toEqual({ keyId, updated: 0 });
    expect(await (await lift(999)).json()).toEqual({ keyId: 999, updated: 0 });

    const { keyId: other } = await (await mint()).json();
    await gw('DELETE', `${KEYS}/${other}`);
    expect(await (await lift(other)).json()).toEqual({ keyId: other, updated: 0 });
  });

  it('mints and revokes nothing: the ledger keeps its keys and records the lift', async () => {
    const { keyId } = await (await mint()).json();
    const { keyId: untouched } = await (await mint('proj_b')).json();
    await lift(keyId);
    expect(readAppKeysControl().minted).toEqual([
      { keyId, projectRef: 'proj_a', revoked: false, lifted: true },
      { keyId: untouched, projectRef: 'proj_b', revoked: false },
    ]);
  });

  it('stands behind the same gate: 401 on a missing or wrong bearer, 503 with no secret', async () => {
    const { keyId } = await (await mint()).json();
    for (const bearer of [null, 'wrong']) {
      const res = await lift(keyId, bearer);
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe('app_key_unauthorized');
    }
    vi.stubEnv(MOTIR_APP_KEY_MINT_SECRET_ENV_VAR, '');
    const closed = await lift(keyId);
    expect(closed.status).toBe(503);
    expect((await closed.json()).error.code).toBe('app_keys_not_configured');
    expect(readAppKeysControl().minted).toEqual([{ keyId, projectRef: 'proj_a', revoked: false }]);
  });

  it('refuses an id that is not a positive integer with 400 app_keys_not_lifted', async () => {
    for (const id of ['abc', '0', '-3', '1.5']) {
      const res = await lift(id);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('app_keys_not_lifted');
    }
  });

  it('through the real client reports the count, and the request is journalled', async () => {
    const minted = await mintGatewayAppKey(clientInput());
    expect(await liftGatewayAppKeyQuota(minted.keyId)).toEqual({ keyId: minted.keyId, updated: 1 });
    expect(await liftGatewayAppKeyQuota(minted.keyId)).toEqual({ keyId: minted.keyId, updated: 0 });
    expect(helper.readAppKeysJournal().at(-1)).toEqual({
      method: 'POST',
      path: `${KEYS}/${minted.keyId}/unlimited`,
      body: null,
    });
    // A one-key revoke still finds its key: the two paths do not shadow each other.
    expect(await revokeGatewayAppKey(minted.keyId)).toEqual({ keyId: minted.keyId, revoked: 1 });
  });
});

// MOTIR-13456 — the usage read the app's own surface makes: figures per key from the
// control file, an answer that can be held open and one that can be refused.
describe('read one key’s usage', () => {
  const usage = (keyId: number | string, bearer?: string | null) =>
    gw('GET', `${KEYS}/${keyId}/usage`, undefined, bearer);

  it('answers a key the spec made one with no ceiling as such, and one set again as capped', async () => {
    helper.setAppKeyUsage(41, { usedQuota: 288_000, remainingQuota: 0, unlimitedQuota: true });
    expect(await (await usage(41)).json()).toEqual({
      keyId: 41,
      usedQuota: 288_000,
      remainingQuota: 0,
      unlimitedQuota: true,
    });
    helper.setAppKeyUsage(41, { usedQuota: 1, remainingQuota: 9 });
    expect(await (await usage(41)).json()).toMatchObject({ unlimitedQuota: false });
  });

  it('answers the figures the spec gave that key, and another key its own', async () => {
    helper.setAppKeyUsage(41, { usedQuota: 300_000, remainingQuota: 1_200_000 });
    helper.setAppKeyUsage(42, { usedQuota: 0, remainingQuota: 2_500_000 });
    const res = await usage(41);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      keyId: 41,
      usedQuota: 300_000,
      remainingQuota: 1_200_000,
      unlimitedQuota: false,
    });
    expect(await (await usage(42)).json()).toEqual({
      keyId: 42,
      usedQuota: 0,
      remainingQuota: 2_500_000,
      unlimitedQuota: false,
    });
  });

  it('through the real client reports the spend, and re-reads the file on every request', async () => {
    helper.setAppKeyUsage(41, { usedQuota: 1, remainingQuota: 9 });
    expect(await readGatewayAppKeySpend(41)).toEqual({
      keyId: 41,
      usedQuota: 1,
      remainingQuota: 9,
      unlimitedQuota: false,
    });
    helper.setAppKeyUsage(41, { usedQuota: 10, remainingQuota: 0 });
    expect(await readGatewayAppKeySpend(41)).toEqual({
      keyId: 41,
      usedQuota: 10,
      remainingQuota: 0,
      unlimitedQuota: false,
    });
  });

  it('answers 404 app_key_not_found for a key it holds no figures for, a minted one included', async () => {
    const { keyId } = await (await mint()).json();
    for (const id of [keyId, 999]) {
      const res = await usage(id);
      expect(res.status).toBe(404);
      expect((await res.json()).error.code).toBe('app_key_not_found');
    }
  });

  it('refuses an id that is not a positive integer with 400 invalid_app_key_request', async () => {
    for (const id of ['abc', '0', '-3', '1.5']) {
      const res = await usage(id);
      expect(res.status, id).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_app_key_request');
    }
  });

  it('stands behind the same gate: 401 on a missing or wrong bearer, 503 with no secret', async () => {
    helper.setAppKeyUsage(41, { usedQuota: 1, remainingQuota: 9 });
    for (const bearer of [null, 'wrong']) {
      const res = await usage(41, bearer);
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe('app_key_unauthorized');
    }
    vi.stubEnv(MOTIR_APP_KEY_MINT_SECRET_ENV_VAR, '');
    const res = await usage(41);
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('app_keys_not_configured');
  });

  it('the refusal answers 500 app_key_usage_not_read, lands in the client, and clears with no restart', async () => {
    helper.setAppKeyUsage(41, { usedQuota: 1, remainingQuota: 9 });
    helper.refuseAppKeyUsage(41);
    const res = await usage(41);
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('app_key_usage_not_read');
    await expect(readGatewayAppKeySpend(41)).rejects.toBeInstanceOf(Error);
    helper.clearAppKeyUsageRefusal(41);
    expect(await readGatewayAppKeySpend(41)).toEqual({
      keyId: 41,
      usedQuota: 1,
      remainingQuota: 9,
      unlimitedQuota: false,
    });
  });

  it('a held answer stays open until released, then answers the figures stored at that moment', async () => {
    helper.setAppKeyUsage(41, { usedQuota: 1, remainingQuota: 9 });
    helper.setAppKeyUsage(42, { usedQuota: 2, remainingQuota: 8 });
    helper.holdAppKeyUsage(41);
    let settled = false;
    const held = usage(41).then((res) => {
      settled = true;
      return res;
    });
    // Another key answers while this one is held, so the hold is per key and blocks nothing.
    expect(await (await usage(42)).json()).toMatchObject({ usedQuota: 2 });
    expect(settled).toBe(false);
    // The request has been made: the journal holds it before the answer is released.
    expect(helper.readAppKeysJournal().map((e) => e.path)).toContain(`${KEYS}/41/usage`);

    helper.setAppKeyUsage(41, { usedQuota: 5, remainingQuota: 5 });
    expect(readAppKeysControl().usage!['41']).toMatchObject({ hold: true, usedQuota: 5 });
    helper.releaseAppKeyUsage(41);
    const res = await held;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      keyId: 41,
      usedQuota: 5,
      remainingQuota: 5,
      unlimitedQuota: false,
    });
  });

  it('a hold or a refusal on a key with no figures yet answers zeros once it is lifted', async () => {
    helper.refuseAppKeyUsage(7);
    expect((await usage(7)).status).toBe(500);
    helper.clearAppKeyUsageRefusal(7);
    expect(await (await usage(7)).json()).toEqual({
      keyId: 7,
      usedQuota: 0,
      remainingQuota: 0,
      unlimitedQuota: false,
    });
    helper.holdAppKeyUsage(8);
    const held = usage(8);
    helper.releaseAppKeyUsage(8);
    expect(await (await held).json()).toEqual({
      keyId: 8,
      usedQuota: 0,
      remainingQuota: 0,
      unlimitedQuota: false,
    });
  });

  it('writes nothing to the ledger and journals a GET with no body', async () => {
    const { keyId } = await (await mint()).json();
    helper.setAppKeyUsage(keyId, { usedQuota: 1, remainingQuota: 9 });
    const before = readAppKeysControl();
    helper.resetAppKeysJournal();
    await usage(keyId);
    expect(readAppKeysControl()).toEqual(before);
    expect(helper.readAppKeysJournal()).toEqual([
      { method: 'GET', path: `${KEYS}/${keyId}/usage`, body: null },
    ]);
  });

  it('is not answered as a revoke or a lift, and they are not answered as a usage read', async () => {
    const { keyId } = await (await mint()).json();
    helper.setAppKeyUsage(keyId, { usedQuota: 1, remainingQuota: 9 });
    expect(await (await gw('DELETE', `${KEYS}/${keyId}`)).json()).toEqual({ keyId, revoked: 1 });
    expect(await (await usage(keyId)).json()).toMatchObject({ keyId, usedQuota: 1 });
    expect(readAppKeysControl().minted).toEqual([{ keyId, projectRef: 'proj_a', revoked: true }]);
  });

  it('resetAppKeyUsage forgets every key’s figures and keeps the minted ledger and the switch', async () => {
    const { keyId } = await (await mint()).json();
    helper.refuseAppKeyMint();
    helper.setAppKeyUsage(keyId, { usedQuota: 1, remainingQuota: 9 });
    helper.resetAppKeyUsage();
    const control = readAppKeysControl();
    expect(control.usage).toBeUndefined();
    expect(control).toMatchObject({ refuseMint: true, minted: [{ keyId }] });
    expect((await usage(keyId)).status).toBe(404);
  });
});

// MOTIR-13655: the run debit read, driven per key and apart from the usage figures.
describe('read one key’s run debit', () => {
  const FROM = 1_700_000_000;
  const TO = FROM + 600;
  const bound = { from: new Date(FROM * 1000), to: new Date(TO * 1000) };
  const debit = (keyId: number | string, query = `from=${FROM}&to=${TO}`, bearer?: string | null) =>
    gw('GET', `${KEYS}/${keyId}/debit?${query}`, undefined, bearer);
  const code = async (res: Response) => (await res.json()).error.code;

  it('answers the debit the spec gave that key with the window echoed, and another key its own', async () => {
    helper.setAppKeyRunDebit(41, 300_000);
    helper.setAppKeyRunDebit(42, 0);
    const res = await debit(41);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ keyId: 41, from: FROM, to: TO, debitedQuota: 300_000 });
    expect(await (await debit(42)).json()).toMatchObject({ keyId: 42, debitedQuota: 0 });
  });

  it('through the real client, and is not the key’s lifetime figure', async () => {
    helper.setAppKeyUsage(41, { usedQuota: 900, remainingQuota: 9 });
    helper.setAppKeyRunDebit(41, 100);
    expect(await readGatewayAppKeyRunDebit(41, bound)).toEqual({ keyId: 41, debitedQuota: 100 });
    expect(await readGatewayAppKeySpend(41)).toMatchObject({ usedQuota: 900 });
  });

  it('refuses an undeclared key with 404, a bad id and a bad window with 400', async () => {
    helper.setAppKeyUsage(41, { usedQuota: 900, remainingQuota: 9 });
    const missing = await debit(41);
    expect(missing.status).toBe(404);
    expect(await code(missing)).toBe('app_key_not_found');
    for (const id of ['abc', '0', '-3', '1.5']) {
      const res = await debit(id);
      expect(res.status, id).toBe(400);
      expect(await code(res)).toBe('invalid_app_key_request');
    }
    helper.setAppKeyRunDebit(41, 1);
    for (const query of ['', `from=${FROM}`, `from=${TO}&to=${FROM}`, `from=-1&to=${TO}`]) {
      const res = await debit(41, query);
      expect(res.status, query).toBe(400);
      expect(await code(res)).toBe('invalid_app_key_request');
    }
  });

  it('stands behind the same gate as the other app-key requests', async () => {
    helper.setAppKeyRunDebit(41, 1);
    expect((await debit(41, undefined, 'wrong')).status).toBe(401);
    vi.stubEnv(MOTIR_APP_KEY_MINT_SECRET_ENV_VAR, '');
    expect((await debit(41)).status).toBe(503);
  });

  it('the refusal answers 500 app_key_debit_not_read and clears with no restart', async () => {
    helper.setAppKeyRunDebit(41, 5);
    helper.refuseAppKeyRunDebit(41);
    const res = await debit(41);
    expect(res.status).toBe(500);
    expect(await code(res)).toBe('app_key_debit_not_read');
    await expect(readGatewayAppKeyRunDebit(41, bound)).rejects.toBeInstanceOf(Error);
    helper.clearAppKeyRunDebitRefusal(41);
    expect(await readGatewayAppKeyRunDebit(41, bound)).toMatchObject({ debitedQuota: 5 });
  });

  it('a held answer stays open until released, then answers the figure stored at that moment', async () => {
    helper.setAppKeyRunDebit(41, 5);
    helper.holdAppKeyRunDebit(41);
    let settled = false;
    const held = debit(41).then((res) => {
      settled = true;
      return res;
    });
    helper.setAppKeyRunDebit(42, 2);
    await debit(42);
    expect(settled).toBe(false);
    helper.setAppKeyRunDebit(41, 8);
    helper.releaseAppKeyRunDebit(41);
    expect(await (await held).json()).toMatchObject({ keyId: 41, debitedQuota: 8 });
  });

  it('a held key forgotten before its release answers zero', async () => {
    helper.holdAppKeyRunDebit(41);
    const held = debit(41);
    await new Promise((resolve) => setTimeout(resolve, 20));
    helper.resetAppKeyRunDebit(41);
    expect(await (await held).json()).toMatchObject({ keyId: 41, debitedQuota: 0 });
  });

  it('writes nothing to the ledger, journals its GET, and shadows no other request', async () => {
    const { keyId } = await (await mint()).json();
    helper.setAppKeyRunDebit(keyId, 1);
    const before = readAppKeysControl();
    helper.resetAppKeysJournal();
    await debit(keyId);
    expect(readAppKeysControl()).toEqual(before);
    expect(helper.readAppKeysJournal()).toEqual([
      { method: 'GET', path: `${KEYS}/${keyId}/debit?from=${FROM}&to=${TO}`, body: null },
    ]);
    expect(await (await gw('DELETE', `${KEYS}/${keyId}`)).json()).toEqual({ keyId, revoked: 1 });
  });

  it('the reset forgets one key or all, and keeps the usage figures and the ledger', async () => {
    await mint();
    helper.setAppKeyUsage(41, { usedQuota: 1, remainingQuota: 9 });
    for (const key of [41, 42]) helper.setAppKeyRunDebit(key, key);
    helper.resetAppKeyRunDebit(41);
    expect((await debit(41)).status).toBe(404);
    expect((await debit(42)).status).toBe(200);
    helper.resetAppKeyRunDebit();
    expect((await debit(42)).status).toBe(404);
    expect(readAppKeysControl()).toMatchObject({ usage: { '41': { usedQuota: 1 } } });
    expect(readAppKeysControl().minted).toHaveLength(1);
  });
});

describe('revoke a project', () => {
  it('counts only that project’s live keys, repeats at 0 and leaves another project alone', async () => {
    const a1 = await (await mint('proj_a')).json();
    await mint('proj_a');
    const other = await (await mint('proj_b')).json();
    await gw('DELETE', `${KEYS}/${a1.keyId}`);

    const res = await gw('DELETE', `${KEYS}?projectRef=proj_a`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projectRef: 'proj_a', revoked: 1 });
    expect(await (await gw('DELETE', `${KEYS}?projectRef=proj_a`)).json()).toEqual({
      projectRef: 'proj_a',
      revoked: 0,
    });
    expect(readAppKeysControl().minted?.find((k) => k.keyId === other.keyId)?.revoked).toBe(false);
    expect(await revokeGatewayAppKeysForProject('proj_b')).toEqual({
      projectRef: 'proj_b',
      revoked: 1,
    });
  });

  it('refuses a blank projectRef', async () => {
    expect((await gw('DELETE', `${KEYS}?projectRef=`)).status).toBe(400);
  });
});

describe('journal', () => {
  it('holds one line per answered request, oldest first, with no secret and no key value', async () => {
    const minted = await (await mint()).json();
    await gw('POST', KEYS, mintBody(), 'wrong');
    helper.refuseAppKeyMint();
    await mint();
    helper.clearAppKeyMintRefusal();
    await gw('DELETE', `${KEYS}/${minted.keyId}`);
    await gw('DELETE', `${KEYS}?projectRef=proj_a`);

    const entries = helper.readAppKeysJournal();
    expect(entries.map((e) => `${e.method} ${e.path}`)).toEqual([
      `POST ${KEYS}`,
      `POST ${KEYS}`,
      `POST ${KEYS}`,
      `DELETE ${KEYS}/${minted.keyId}`,
      `DELETE ${KEYS}?projectRef=proj_a`,
    ]);
    expect(entries[0]!.body).toEqual(mintBody());
    const everything = [journalPath, controlPath].map((f) => readFileSync(f, 'utf8')).join('\n');
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(minted.key);
    expect(everything.toLowerCase()).not.toContain('authorization');
    expect(readdirSync(dir).sort()).toEqual(['control.json', 'journal.jsonl']);
  });

  it('a journal that cannot be written never fails the request', async () => {
    vi.stubEnv('MOTIR_APP_KEYS_JOURNAL_PATH', dir);
    expect((await mint()).status).toBe(201);
  });

  it('a body that is not a JSON object is journalled as null and refused', async () => {
    const res = await fetch(`${GW}${KEYS}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}` },
      body: '[1]',
    });
    expect(res.status).toBe(400);
    expect(helper.readAppKeysJournal()[0]!.body).toBeNull();
  });

  it('with the control path unset the seam declares nothing and keeps no ledger', async () => {
    vi.stubEnv('MOTIR_APP_KEYS_CONTROL_PATH', '');
    expect((await mint()).status).toBe(201);
    vi.stubEnv('MOTIR_APP_KEYS_CONTROL_PATH', controlPath);
  });

  it('with no journal path a request still answers and writes nothing', async () => {
    vi.stubEnv('MOTIR_APP_KEYS_JOURNAL_PATH', '');
    expect((await mint()).status).toBe(201);
    expect(readFileSync(journalPath, 'utf8')).toBe('');
  });
});

describe('path ownership', () => {
  it('answers nothing on the self-serve-keys or run-keys paths of the same origin', async () => {
    for (const path of ['/api/motir/selfserve-keys', '/api/motir/run-keys']) {
      await expect(gw('POST', path, {})).rejects.toThrow();
    }
    expect(helper.readAppKeysJournal()).toEqual([]);
  });
});

describe('spec helper', () => {
  // A reader that opened the file before a write must still read the whole old file: written
  // in place, it can read an empty one, which ends a held answer early with zeros.
  it.each([
    ['the spec', () => helper.releaseAppKeyUsage(7)],
    ['the server', () => gw('POST', KEYS, mintBody())],
  ])('%s replaces the control file whole, never in place', async (_writer, write) => {
    helper.setAppKeyUsage(7, { usedQuota: 5, remainingQuota: 6 });
    helper.holdAppKeyUsage(7);
    const before = readFileSync(controlPath, 'utf8');
    const reader = openSync(controlPath, 'r');
    try {
      await write();
      expect(readFileSync(reader, 'utf8')).toBe(before);
      expect(readFileSync(controlPath, 'utf8')).not.toBe(before);
    } finally {
      closeSync(reader);
    }
  });

  it('refuse / clear keep the minted ledger; reset empties the journal', async () => {
    const { keyId } = await (await mint()).json();
    helper.refuseAppKeyMint();
    expect(readAppKeysControl()).toMatchObject({
      refuseMint: true,
      minted: [{ keyId, projectRef: 'proj_a', revoked: false }],
    });
    helper.clearAppKeyMintRefusal();
    const control = readAppKeysControl();
    expect(control.refuseMint).toBeUndefined();
    expect(control.minted).toHaveLength(1);
    expect(helper.readAppKeysJournal()).toHaveLength(1);
    helper.resetAppKeysJournal();
    expect(helper.readAppKeysJournal()).toEqual([]);
  });

  it('throws a named error when a path is unset', () => {
    vi.stubEnv('MOTIR_APP_KEYS_CONTROL_PATH', '');
    vi.stubEnv('MOTIR_APP_KEYS_JOURNAL_PATH', '');
    for (const call of [
      helper.refuseAppKeyMint,
      helper.clearAppKeyMintRefusal,
      helper.resetAppKeysJournal,
      helper.readAppKeysJournal,
      helper.resetAppKeyUsage,
      () => helper.setAppKeyUsage(1, { usedQuota: 0, remainingQuota: 1 }),
      () => helper.holdAppKeyUsage(1),
      () => helper.releaseAppKeyUsage(1),
      () => helper.refuseAppKeyUsage(1),
      () => helper.clearAppKeyUsageRefusal(1),
      helper.resetAppKeyRunDebit,
      () => helper.setAppKeyRunDebit(1, 0),
      () => helper.holdAppKeyRunDebit(1),
      () => helper.releaseAppKeyRunDebit(1),
      () => helper.refuseAppKeyRunDebit(1),
      () => helper.clearAppKeyRunDebitRefusal(1),
    ]) {
      expect(call).toThrow(helper.AppKeysSeamPathUnsetError);
    }
    vi.stubEnv('MOTIR_APP_KEYS_CONTROL_PATH', controlPath);
  });
});
