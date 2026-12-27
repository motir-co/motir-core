// MOTIR-13358 — the Apps room's page token: a round trip, and every malformed token refused.
import { describe, expect, it } from 'vitest';

import { decodeAppsCursor, encodeAppsCursor } from '@/lib/hosting/appsRoomCursor';
import { InvalidAppsCursorError } from '@/lib/hosting/errors';

const token = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

describe('the Apps room cursor', () => {
  it('round-trips a position', () => {
    const position = { createdAt: '2026-12-01T10:00:00.000Z', id: 'build_1' };
    const encoded = encodeAppsCursor(position);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeAppsCursor(encoded)).toEqual(position);
  });

  it.each([
    ['text that is not base64url JSON', 'not-a-cursor'],
    ['an empty token', ''],
    ['an object, not a tuple', token({ createdAt: '2026-12-01T10:00:00.000Z', id: 'b' })],
    ['a tuple of one', token(['2026-12-01T10:00:00.000Z'])],
    ['a tuple of three', token(['2026-12-01T10:00:00.000Z', 'b', 'c'])],
    ['a date that is not a string', token([1764583200000, 'b'])],
    ['a date that does not parse', token(['yesterday', 'b'])],
    ['an id that is not a string', token(['2026-12-01T10:00:00.000Z', 7])],
    ['an empty id', token(['2026-12-01T10:00:00.000Z', ''])],
    ['a bare null', token(null)],
  ])('refuses %s', (_label, raw) => {
    let thrown: unknown;
    try {
      decodeAppsCursor(raw);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(InvalidAppsCursorError);
    expect((thrown as InvalidAppsCursorError).code).toBe('INVALID_APPS_CURSOR');
  });
});
