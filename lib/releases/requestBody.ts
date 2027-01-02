import { NextResponse } from 'next/server';
import type { CreateReleaseWithCardsInput, UpdateReleaseInput } from '@/lib/dto/releases';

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

const isIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => isText(id) && id !== '');

async function readObject(req: Pick<Request, 'json'>): Promise<Read<Record<string, unknown>>> {
  const body: unknown = await req.json().catch(() => null);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return refuse('Expected a JSON object.');
  }
  return { ok: true, input: body as Record<string, unknown> };
}

function fieldsOf(body: Record<string, unknown>): Read<UpdateReleaseInput> {
  const { version, releaseDate, description } = body;
  if (version !== undefined && !isText(version)) return refuse('`version` must be text.');
  if (releaseDate !== undefined && !isText(releaseDate)) {
    return refuse('`releaseDate` must be text.');
  }
  if (description !== undefined && description !== null && !isText(description)) {
    return refuse('`description` must be text or null.');
  }
  return { ok: true, input: { version, releaseDate, description } };
}

export async function readReleaseEdit(req: Request): Promise<Read<UpdateReleaseInput>> {
  const body = await readObject(req);
  return body.ok ? fieldsOf(body.input) : body;
}

/** A create may bring existing cards along (MOTIR-13916). Without any, `cardIds` is empty. */
/** A delete's body is optional, and so is its one field: left out, no choice was made. */
export async function readReleaseDelete(
  req: Request,
): Promise<Read<{ moveCardsTo?: string | null }>> {
  const sent = await req.text();
  if (sent.trim() === '') return { ok: true, input: {} };
  const body = await readObject(new Response(sent));
  if (!body.ok) return body;
  const { moveCardsTo } = body.input;
  if (moveCardsTo === undefined) return { ok: true, input: {} };
  if (moveCardsTo !== null && (!isText(moveCardsTo) || moveCardsTo === '')) {
    return refuse('`moveCardsTo` must be the id of a release or null.');
  }
  return { ok: true, input: { moveCardsTo } };
}

export async function readNewRelease(req: Request): Promise<Read<CreateReleaseWithCardsInput>> {
  const body = await readObject(req);
  if (!body.ok) return body;
  const read = fieldsOf(body.input);
  if (!read.ok) return read;
  const { version, releaseDate, description = null } = read.input;
  if (version === undefined || releaseDate === undefined) {
    return refuse('A release needs a `version` and a `releaseDate`.');
  }
  const { cardIds = [], confirmedCardIds = [] } = body.input;
  if (!isIds(cardIds)) return refuse('`cardIds` must be a list of card ids.');
  if (!isIds(confirmedCardIds)) return refuse('`confirmedCardIds` must be a list of card ids.');
  return {
    ok: true,
    input: { version, releaseDate, description, cardIds, confirmedCardIds },
  };
}
