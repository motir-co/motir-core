// MOTIR-13613 — the app gate's admission, as pure functions: what it carries, which host
// it is good for, what makes it refused, and where it may send the browser.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mintAppAdmission, verifyAppAdmission } from '@/lib/hosting/appGate';
import { mintAdmission, mintGatePass, verifyAdmission, verifyGatePass } from '@/lib/preview/gate';

const KEY = 'test-gate-signing-key';
const HOST = 'shop--acme.motir.site';
const NOW = new Date('2026-12-27T12:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

const mint = (over: Partial<{ host: string; returnPath: string }> = {}) =>
  mintAppAdmission({ host: HOST, sub: 'user-1', returnPath: '/', ...over }, KEY, NOW);
/** A token over any payload, signed as the gate signs its own. */
const signed = (raw: string) => {
  const body = Buffer.from(raw).toString('base64url');
  const mac = createHmac('sha256', KEY).update(`app-admission.${body}`).digest('base64url');
  return `${body}.${mac}`;
};

describe('an app admission', () => {
  it('carries the host, the person, a fresh id, a 60-second life and the path', () => {
    const { token, admission } = mint({ returnPath: '/orders?page=2' });
    expect(admission).toEqual({
      host: HOST,
      sub: 'user-1',
      jti: expect.stringMatching(/^[0-9a-f-]{36}$/),
      exp: NOW.getTime() + 60_000,
      returnPath: '/orders?page=2',
    });
    expect(verifyAppAdmission(token, HOST, KEY, NOW)).toEqual({ ok: true, admission });
    expect(mint().admission.jti).not.toBe(admission.jti);
  });

  it('is good for the host it was minted for and no other', () => {
    expect(verifyAppAdmission(mint().token, 'other--acme.motir.site', KEY, NOW)).toEqual({
      ok: false,
      refusal: 'other_host',
    });
  });

  it('is good until its expiry and not at it', () => {
    const { token } = mint();
    expect(verifyAppAdmission(token, HOST, KEY, at(59_999)).ok).toBe(true);
    expect(verifyAppAdmission(token, HOST, KEY, at(60_000))).toEqual({
      ok: false,
      refusal: 'expired',
    });
  });

  it.each([
    ['nothing', null],
    ['an absent one', undefined],
    ['an empty one', ''],
    ['no signature', 'abc'],
    ['an empty signature', 'abc.'],
    ['three parts', 'a.b.c'],
    ['a signed body that is no JSON', signed('not json')],
    ['a signed body that is no object', signed('null')],
    ['a signed body with no id', signed(JSON.stringify({ host: HOST, sub: 'u', exp: 9e15 }))],
    [
      'a signed body with no path',
      signed(JSON.stringify({ host: HOST, sub: 'u', jti: 'j', exp: 9e15 })),
    ],
  ])('refuses %s as malformed', (_name, token) => {
    expect(verifyAppAdmission(token, HOST, KEY, NOW)).toEqual({ ok: false, refusal: 'malformed' });
  });

  it('refuses one that was altered, or signed with another key', () => {
    const { token } = mint();
    const [body, mac] = token.split('.') as [string, string];
    const changed = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), sub: 'user-2' }),
    ).toString('base64url');
    for (const bad of [`${changed}.${mac}`, `${body}.${mac.slice(0, -4)}`]) {
      expect(verifyAppAdmission(bad, HOST, KEY, NOW)).toEqual({ ok: false, refusal: 'tampered' });
    }
    expect(verifyAppAdmission(token, HOST, 'another-key', NOW)).toMatchObject({
      refusal: 'tampered',
    });
  });

  it('is no preview admission and no cookie, and neither of those is one', () => {
    const preview = mintAdmission({ host: HOST, sub: 'user-1' }, KEY, NOW);
    const cookie = mintGatePass(preview.admission, KEY, NOW);
    for (const other of [preview.token, cookie]) {
      expect(verifyAppAdmission(other, HOST, KEY, NOW)).toEqual({ ok: false, refusal: 'tampered' });
    }
    const { token } = mint();
    expect(verifyAdmission(token, HOST, KEY, NOW)).toEqual({ ok: false, refusal: 'tampered' });
    expect(verifyGatePass(token, HOST, KEY, NOW)).toBeNull();
  });
});

describe('where it may send the browser', () => {
  it.each(['/', '/orders', '/orders?page=2&sort=name', '/a/b#c'])('keeps %s', (path) => {
    expect(mint({ returnPath: path }).admission.returnPath).toBe(path);
  });

  it.each([
    'https://evil.example/',
    '//evil.example',
    '/\\evil.example',
    '/a\u0000b',
    '/a\nb',
    '/%2F%2Fevil.example',
    '/.//evil.example',
    '/%5Cevil.example',
    '/%252F%252Fevil.example',
    '/%0Ab',
    'orders',
    '',
  ])('reduces %j to the root', (path) => {
    expect(mint({ returnPath: path }).admission.returnPath).toBe('/');
  });

  it('is made safe again on the way out, whatever was signed', () => {
    const token = signed(
      JSON.stringify({ host: HOST, sub: 'u', jti: 'j', exp: 9e15, returnPath: '//evil.example' }),
    );
    expect(verifyAppAdmission(token, HOST, KEY, NOW)).toMatchObject({
      admission: { returnPath: '/' },
    });
  });
});
