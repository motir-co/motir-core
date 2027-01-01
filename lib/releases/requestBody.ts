import { NextResponse } from 'next/server';
import type { CreateReleaseInput, UpdateReleaseInput } from '@/lib/dto/releases';

// What a create or an edit sends (Story MOTIR-7138 · MOTIR-13853). Only the SHAPE is
// checked here, because what arrives over HTTP can be anything; whether a version or a
// date is acceptable is the service's. Any other field is ignored, `stage` included, so
// nobody marks a release released through these routes.

type Read<T> = { ok: true; input: T } | { ok: false; response: NextResponse };

function refuse(error: string): { ok: false; response: NextResponse } {
  return {
    ok: false,
    response: NextResponse.json({ error, code: 'BAD_REQUEST' }, { status: 400 }),
  };
}

/** Text the database can store: it has no way to hold a NUL. */
const isText = (value: unknown): value is string =>
  typeof value === 'string' && !value.includes('\u0000');

async function readFields(req: Request): Promise<Read<UpdateReleaseInput>> {
  const body: unknown = await req.json().catch(() => null);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return refuse('Expected a JSON object.');
  }
  const { version, releaseDate, description } = body as Record<string, unknown>;
  if (version !== undefined && !isText(version)) return refuse('`version` must be text.');
  if (releaseDate !== undefined && !isText(releaseDate)) {
    return refuse('`releaseDate` must be text.');
  }
  if (description !== undefined && description !== null && !isText(description)) {
    return refuse('`description` must be text or null.');
  }
  return { ok: true, input: { version, releaseDate, description } };
}

export const readReleaseEdit = readFields;

export async function readNewRelease(req: Request): Promise<Read<CreateReleaseInput>> {
  const read = await readFields(req);
  if (!read.ok) return read;
  const { version, releaseDate, description = null } = read.input;
  if (version === undefined || releaseDate === undefined) {
    return refuse('A release needs a `version` and a `releaseDate`.');
  }
  return { ok: true, input: { version, releaseDate, description } };
}
