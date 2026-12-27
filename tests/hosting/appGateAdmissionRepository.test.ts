// MOTIR-13611 — the app gate's consumed admissions, against a real Postgres. What makes
// an admission single-use is this table alone: the signature cannot know it was used.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { appGateAdmissionRepository } from '@/lib/repositories/appGateAdmissionRepository';
import { withSystemContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { isRlsDenial, RLS_DENIAL } from '../helpers/sqlstate';

const HOST = 'my-app--acme.motir.site';
const NOW = new Date('2026-12-27T12:00:00.000Z');
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

const consume = (jti: string, expiresAt: Date = at(60_000)) =>
  withSystemContext((tx) => appGateAdmissionRepository.consume({ jti, host: HOST, expiresAt }, tx));
const stored = async () =>
  (await adminDb.appGateAdmission.findMany({ orderBy: { jti: 'asc' } })).map((row) => row.jti);
// `truncateAuthTables` does not reach a table no tenant owns, so this suite clears its own.
const clear = () => adminDb.appGateAdmission.deleteMany();

beforeEach(clear);
afterEach(clear);
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('consume', () => {
  it('records an admission the first time and refuses it the second', async () => {
    expect(await consume('jti-1')).toBe(true);
    expect(await consume('jti-1')).toBe(false);
    const [row] = await adminDb.appGateAdmission.findMany();
    expect(row).toMatchObject({ jti: 'jti-1', host: HOST, expiresAt: at(60_000) });
    expect(row!.consumedAt).toBeInstanceOf(Date);
  });

  it('keeps a replay from rewriting what the first use recorded', async () => {
    await consume('jti-1');
    await withSystemContext((tx) =>
      appGateAdmissionRepository.consume(
        { jti: 'jti-1', host: 'other--acme.motir.site', expiresAt: at(999_000) },
        tx,
      ),
    );
    expect(await adminDb.appGateAdmission.findMany()).toMatchObject([
      { host: HOST, expiresAt: at(60_000) },
    ]);
  });

  it('gives two concurrent uses of one admission exactly one winner', async () => {
    const answers = await Promise.all([consume('raced'), consume('raced')]);
    expect(answers.sort()).toEqual([false, true]);
    expect(await stored()).toEqual(['raced']);
  });
});

describe('deleteExpired', () => {
  it('deletes only what expired before the moment, and keeps what expires at it or later', async () => {
    await consume('a-before', at(-1));
    await consume('b-at', NOW);
    await consume('c-after', at(1));
    expect(await withSystemContext((tx) => appGateAdmissionRepository.deleteExpired(NOW, tx))).toBe(
      1,
    );
    expect(await stored()).toEqual(['b-at', 'c-after']);
  });
});

describe('row-level security', () => {
  it('refuses a write that carries no system context', async () => {
    const insert = db.$transaction((tx) =>
      appGateAdmissionRepository.consume({ jti: 'plain', host: HOST, expiresAt: NOW }, tx),
    );
    await expect(insert, RLS_DENIAL).rejects.toSatisfy(isRlsDenial);
    expect(await stored()).toEqual([]);
  });

  it('shows and deletes nothing without a system context', async () => {
    await consume('kept', at(-1));
    expect(await db.$transaction((tx) => appGateAdmissionRepository.deleteExpired(NOW, tx))).toBe(
      0,
    );
    expect(await db.$transaction((tx) => tx.appGateAdmission.count())).toBe(0);
    expect(await stored()).toEqual(['kept']);
  });
});
