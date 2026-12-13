#!/usr/bin/env node
// append-scip.mjs <base.scip> <extra.scip>: append the documents of a second SCIP
// index to the first (MOTIR-12841).
//
// scip-typescript indexes the files of ONE program. motir-core's root tsconfig.json
// is the product program and leaves tests/ and scripts/ to configs of their own, so
// the CI upload indexes them in a second program (a program of the whole repository
// ran the indexer out of its heap) and this step joins the two into the one file the
// code graph ingests.
//
// What is appended: every Document (top-level field 2) of <extra> whose
// relative_path <base> does not already hold — one file is one document. What is not:
// the metadata (field 1), which ingestion accepts exactly once and <base> already
// carries, and the external symbols (field 3), which <base> carries for the
// dependencies it resolved. Nothing is decoded below a document's path: occurrences
// are copied as the bytes they are.
//
// The file is read whole before a byte is written, so an <extra> that is not a
// SCIP file appends nothing and the step fails.
import { readFileSync, appendFileSync } from 'node:fs';

/** Read a base-128 varint at `at`: [value, next offset]. */
function varint(buf, at) {
  let value = 0;
  let shift = 0;
  let i = at;
  for (;;) {
    if (i >= buf.length) throw new Error('truncated varint');
    const b = buf[i++];
    value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [value, i];
    shift += 7;
    if (shift > 63) throw new Error('varint too long');
  }
}

/** The top-level fields of an Index: { field, start, end, body } for each. */
export function fields(buf) {
  const out = [];
  let at = 0;
  while (at < buf.length) {
    const start = at;
    const [tag, afterTag] = varint(buf, at);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    let end;
    let body = null;
    if (wire === 2) {
      const [len, bodyAt] = varint(buf, afterTag);
      end = bodyAt + len;
      if (end > buf.length) throw new Error('truncated field');
      body = buf.subarray(bodyAt, end);
    } else if (wire === 0) {
      end = varint(buf, afterTag)[1];
    } else if (wire === 1) {
      end = afterTag + 8;
    } else if (wire === 5) {
      end = afterTag + 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
    if (end > buf.length) throw new Error('truncated field');
    out.push({ field, start, end, body });
    at = end;
  }
  return out;
}

/** A Document's relative_path (its field 1). */
export function documentPath(body) {
  const f = fields(body).find((x) => x.field === 1 && x.body);
  if (!f) throw new Error('a document with no relative_path');
  return f.body.toString('utf8');
}

/** The bytes of <extra>'s documents that <base> does not hold, and how many were skipped. */
export function documentsToAppend(base, extra) {
  const seen = new Set(
    fields(base)
      .filter((f) => f.field === 2 && f.body)
      .map((f) => documentPath(f.body)),
  );
  const chunks = [];
  let skipped = 0;
  for (const f of fields(extra)) {
    if (f.field !== 2 || !f.body) continue;
    const path = documentPath(f.body);
    if (seen.has(path)) {
      skipped += 1;
      continue;
    }
    seen.add(path);
    chunks.push(extra.subarray(f.start, f.end));
  }
  return { bytes: Buffer.concat(chunks), count: chunks.length, skipped };
}

/**
 * The command: returns the exit code, printing what it did.
 *
 * @param {string[]} args
 * @param {{ log: (m: string) => void, error: (m: string) => void }} [log]
 * @returns {number}
 */
export function run(args, log = console) {
  if (args.length !== 2 || !args[0] || !args[1]) {
    log.error('usage: append-scip.mjs <base.scip> <extra.scip>');
    return 2;
  }
  const [basePath, extraPath] = args;
  const { bytes, count, skipped } = documentsToAppend(
    readFileSync(basePath),
    readFileSync(extraPath),
  );
  if (count === 0) {
    log.error(`append-scip: ${extraPath} added no document (${skipped} already in ${basePath})`);
    return 1;
  }
  appendFileSync(basePath, bytes);
  log.log(`append-scip: appended ${count} documents (${skipped} already present)`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = run(process.argv.slice(2));
}
