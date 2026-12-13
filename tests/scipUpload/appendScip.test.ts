import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs script with no declaration file
import {
  documentPath,
  documentsToAppend,
  fields,
  run,
} from '../../scripts/scip-upload/append-scip.mjs';

// `scripts/scip-upload/append-scip.mjs` joins the second program's SCIP file onto the
// first before the CI upload (MOTIR-12841). SCIP is protobuf; the cases below build
// Index messages by hand: metadata (field 1), documents (field 2), external symbols (3).

const varint = (n: number): Buffer => {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
};
const lenField = (field: number, body: Buffer): Buffer =>
  Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
const doc = (path: string, extra = ''): Buffer =>
  lenField(2, Buffer.concat([lenField(1, Buffer.from(path)), lenField(2, Buffer.from(extra))]));
const metadata = lenField(1, Buffer.from('meta'));
const external = lenField(3, Buffer.from('ext'));

const script = join(process.cwd(), 'scripts/scip-upload/append-scip.mjs');

describe('append-scip', () => {
  it('reads every top-level field with its span', () => {
    const buf = Buffer.concat([metadata, doc('a.ts'), external]);
    expect(fields(buf).map((f: { field: number }) => f.field)).toEqual([1, 2, 3]);
  });

  it('reads a document path', () => {
    const body = fields(doc('tests/a.ts'))[0].body;
    expect(documentPath(body)).toBe('tests/a.ts');
  });

  it('refuses a document with no path', () => {
    expect(() => documentPath(lenField(2, Buffer.from('x')))).toThrow('no relative_path');
  });

  it('takes the documents the base lacks, never the metadata or external symbols', () => {
    const base = Buffer.concat([metadata, doc('lib/a.ts')]);
    const extra = Buffer.concat([metadata, doc('tests/b.ts'), doc('scripts/c.ts'), external]);
    const got = documentsToAppend(base, extra);
    expect(got.count).toBe(2);
    expect(got.skipped).toBe(0);
    expect(got.bytes).toEqual(Buffer.concat([doc('tests/b.ts'), doc('scripts/c.ts')]));
  });

  it('skips a path the base already holds, and a path repeated in the extra', () => {
    const base = Buffer.concat([metadata, doc('tests/b.ts')]);
    const extra = Buffer.concat([doc('tests/b.ts', 'other'), doc('tests/d.ts'), doc('tests/d.ts')]);
    const got = documentsToAppend(base, extra);
    expect(got.count).toBe(1);
    expect(got.skipped).toBe(2);
    expect(got.bytes).toEqual(doc('tests/d.ts'));
  });

  it('walks fixed-width and varint fields, and refuses truncation and unknown wire types', () => {
    const mixed = Buffer.concat([
      varint(5 * 8 + 0),
      varint(300),
      varint(6 * 8 + 1),
      Buffer.alloc(8),
      varint(7 * 8 + 5),
      Buffer.alloc(4),
    ]);
    expect(fields(mixed).map((f: { field: number }) => f.field)).toEqual([5, 6, 7]);
    expect(() => fields(Buffer.from([0x80]))).toThrow('truncated varint');
    expect(() => fields(Buffer.from([0x12, 0x05, 0x01]))).toThrow('truncated field');
    expect(() => fields(Buffer.from([0x0b]))).toThrow('unsupported wire type');
    expect(() => fields(Buffer.from([0x09, 0x00]))).toThrow('truncated field');
    expect(() => fields(Buffer.from([0x08, 0x80]))).toThrow('truncated varint');
    expect(() => fields(Buffer.from([0x08, ...Array(11).fill(0x80), 0x01]))).toThrow(
      'varint too long',
    );
  });

  it('appends to the base file and says how many', () => {
    const dir = mkdtempSync(join(tmpdir(), 'append-scip-'));
    const base = join(dir, 'index.scip');
    const extra = join(dir, 'extra.scip');
    writeFileSync(base, Buffer.concat([metadata, doc('lib/a.ts')]));
    writeFileSync(extra, Buffer.concat([metadata, doc('tests/b.ts'), doc('lib/a.ts')]));
    const out = execFileSync('node', [script, base, extra], { encoding: 'utf8' });
    expect(out).toContain('appended 1 documents (1 already present)');
    expect(readFileSync(base)).toEqual(
      Buffer.concat([metadata, doc('lib/a.ts'), doc('tests/b.ts')]),
    );
  });

  it('fails, leaving the base untouched, when the extra adds nothing or is not SCIP', () => {
    const dir = mkdtempSync(join(tmpdir(), 'append-scip-'));
    const base = join(dir, 'index.scip');
    const extra = join(dir, 'extra.scip');
    const original = Buffer.concat([metadata, doc('lib/a.ts')]);
    writeFileSync(base, original);
    writeFileSync(extra, doc('lib/a.ts'));
    expect(spawnSync('node', [script, base, extra]).status).toBe(1);
    writeFileSync(extra, Buffer.from([0x12, 0x09, 0x01]));
    expect(spawnSync('node', [script, base, extra]).status).not.toBe(0);
    expect(readFileSync(base)).toEqual(original);
  });

  it('prints its usage on the wrong arguments', () => {
    const r = spawnSync('node', [script, 'only-one'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: append-scip.mjs');
  });

  it('runs in-process: the exit codes and what it logs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'append-scip-'));
    const base = join(dir, 'index.scip');
    const extra = join(dir, 'extra.scip');
    writeFileSync(base, Buffer.concat([metadata, doc('lib/a.ts')]));
    writeFileSync(extra, doc('tests/b.ts'));
    const lines: string[] = [];
    const log = { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    expect(run([base, extra], log)).toBe(0);
    expect(run([base, extra], log)).toBe(1);
    expect(run([base], log)).toBe(2);
    expect(lines.join('\n')).toMatch(/appended 1 documents[\s\S]*added no document[\s\S]*usage/);
  });
});
