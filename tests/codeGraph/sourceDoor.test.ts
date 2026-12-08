import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CODE_GRAPH_SOURCE_DOOR_PATH,
  CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS,
  signSourceDoorToken,
  sourceDoorUrl,
  verifySourceDoorToken,
  type SourceDoorTarget,
} from '@/lib/codeGraph/sourceDoor';

// THE CODE-GRAPH SOURCE DOOR'S TOKEN (MOTIR-12694): what it names, how long it
// verifies, and what does not verify. The door itself — the redirect it answers —
// is `tests/codeGraph/sourceDoorRoute.test.ts`.

const COMMIT = 'c0ffee'.padEnd(40, '1');
const TARGET: SourceDoorTarget = {
  provider: 'github',
  installationId: '4242',
  owner: 'moooon',
  name: 'motir-core',
  commit: COMMIT,
};
const NOW = new Date('2026-12-08T15:25:43.000Z');

beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'source-door-test-secret');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The token with its payload replaced, re-encoded, signature kept. */
function withPayload(token: string, edit: (claims: Record<string, unknown>) => void): string {
  const [payload, signature] = token.split('.') as [string, string];
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
  edit(claims);
  return `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
}

/** A token signed with the app's secret, but WITHOUT the door's context. */
function signedWithoutContext(claims: object): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', 'source-door-test-secret')
    .update(payload)
    .digest('base64url');
  return `${payload}.${signature}`;
}

describe('a door token names one repository at one commit', () => {
  it('verifies to exactly the target it was signed for, with a 24-hour expiry', () => {
    const verdict = verifySourceDoorToken(signSourceDoorToken(TARGET, NOW), NOW);
    expect(verdict).toEqual({
      ok: true,
      claims: { ...TARGET, exp: NOW.getTime() / 1000 + CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS },
    });
    expect(CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS).toBe(86_400);
  });

  it('is deterministic for one target and one instant', () => {
    expect(signSourceDoorToken(TARGET, NOW)).toBe(signSourceDoorToken(TARGET, NOW));
  });

  it('refuses to sign a branch name: the door serves a commit, never a moving ref', () => {
    expect(() => signSourceDoorToken({ ...TARGET, commit: 'main' }, NOW)).toThrow(/40-hex commit/);
  });

  it('is served at the app origin, under the door path', () => {
    vi.stubEnv('MOTIR_BASE_URL', 'https://app.motir.co/');
    const url = sourceDoorUrl(TARGET, NOW);
    expect(url).toBe(
      `https://app.motir.co${CODE_GRAPH_SOURCE_DOOR_PATH}/${signSourceDoorToken(TARGET, NOW)}`,
    );
  });

  it('carries no host credential: the claims are the repository, the commit and an expiry', () => {
    const [payload] = signSourceDoorToken(TARGET, NOW).split('.') as [string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as object;
    expect(Object.keys(claims)).toEqual([
      'provider',
      'installationId',
      'owner',
      'name',
      'commit',
      'exp',
    ]);
  });
});

describe('a door token that does not verify', () => {
  const token = () => signSourceDoorToken(TARGET, NOW);

  it('verifies thirty minutes after the handoff, and up to the last second of its day', () => {
    const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
    expect(verifySourceDoorToken(token(), later(30 * 60)).ok).toBe(true);
    expect(verifySourceDoorToken(token(), later(CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS - 1)).ok).toBe(
      true,
    );
    expect(verifySourceDoorToken(token(), later(CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS))).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('is refused when any claim is changed: another commit, repository or expiry', () => {
    for (const edit of [
      (c: Record<string, unknown>) => (c['commit'] = 'beef'.padEnd(40, '2')),
      (c: Record<string, unknown>) => (c['name'] = 'motir-ai'),
      (c: Record<string, unknown>) => (c['installationId'] = '1'),
      (c: Record<string, unknown>) => (c['exp'] = Number(c['exp']) + 86_400),
    ]) {
      expect(verifySourceDoorToken(withPayload(token(), edit), NOW)).toEqual({
        ok: false,
        reason: 'bad_signature',
      });
    }
  });

  it('is refused when signed with another secret', () => {
    const forged = token();
    vi.stubEnv('BETTER_AUTH_SECRET', 'another-secret');
    expect(verifySourceDoorToken(forged, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it("is refused when signed with the app's secret but without the door's context", () => {
    const exp = NOW.getTime() / 1000 + 60;
    expect(verifySourceDoorToken(signedWithoutContext({ ...TARGET, exp }), NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it.each([
    ['no separator', 'abc'],
    ['an empty payload', '.abc'],
    ['two separators', 'a.b.c'],
    ['a short signature', `${token().split('.')[0]!}.c2ln`],
  ])('is refused as %s', (_label, raw) => {
    expect(verifySourceDoorToken(raw, NOW).ok).toBe(false);
  });

  it('is refused as malformed when a correctly signed payload is not a door claim', () => {
    const sign = (claims: unknown) => {
      const payload = Buffer.from(
        typeof claims === 'string' ? claims : JSON.stringify(claims),
      ).toString('base64url');
      const signature = createHmac('sha256', 'source-door-test-secret')
        .update(`code-graph-source-door.v1.${payload}`)
        .digest('base64url');
      return `${payload}.${signature}`;
    };
    const exp = NOW.getTime() / 1000 + 60;
    for (const claims of [
      'not json',
      null,
      { ...TARGET, exp, commit: 'main' },
      { ...TARGET, exp, provider: 'bitbucket' },
      { ...TARGET, exp, owner: '' },
      { ...TARGET, exp: 'tomorrow' },
      { ...TARGET, exp: 1.5 },
    ]) {
      expect(verifySourceDoorToken(sign(claims), NOW)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('needs the signing secret, and says so', () => {
    vi.stubEnv('BETTER_AUTH_SECRET', '');
    expect(() => signSourceDoorToken(TARGET, NOW)).toThrow(/BETTER_AUTH_SECRET is not set/);
  });
});
