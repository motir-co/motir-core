import { NextResponse } from 'next/server';

// What a review or a save of cards' release sends (Story MOTIR-7139 · MOTIR-13915). Only
// the SHAPE is checked here; whether a card or a release will do is the service's.

type Read<T> = { ok: true; input: T } | { ok: false; response: NextResponse };

const refuse = (error: string): { ok: false; response: NextResponse } => ({
  ok: false,
  response: NextResponse.json({ error, code: 'BAD_REQUEST' }, { status: 400 }),
});

/** Text the database can store: it has no way to hold a NUL. */
const isText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !value.includes('\u0000');

const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

async function readObject(req: Request): Promise<Record<string, unknown> | null> {
  const body: unknown = await req.json().catch(() => null);
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

const NOT_AN_OBJECT = 'Expected a JSON object.';
const NO_CARDS = '`cardIds` must be a list with at least one card id.';
const NO_RELEASE = '`releaseId` must be a release id, or null to clear.';

export async function readCardReleaseReview(
  req: Request,
): Promise<
  Read<{ cardIds: string[]; release: { releaseId: string | null } | { releaseDate: string } }>
> {
  const body = await readObject(req);
  if (!body) return refuse(NOT_AN_OBJECT);
  const { cardIds, releaseId, releaseDate } = body;
  if (!isTexts(cardIds) || cardIds.length === 0) return refuse(NO_CARDS);
  if (releaseDate !== undefined) {
    if (releaseId !== undefined) return refuse('Send `releaseId` or `releaseDate`, not both.');
    if (!isText(releaseDate)) return refuse('`releaseDate` must be text.');
    return { ok: true, input: { cardIds, release: { releaseDate } } };
  }
  if (releaseId !== null && !isText(releaseId)) return refuse(NO_RELEASE);
  return { ok: true, input: { cardIds, release: { releaseId } } };
}

export async function readCardReleaseSave(req: Request): Promise<
  Read<{
    cardIds: string[];
    releaseId: string | null;
    skipDone: boolean;
    confirmedCardIds: string[];
  }>
> {
  const body = await readObject(req);
  if (!body) return refuse(NOT_AN_OBJECT);
  const { cardIds, releaseId, skipDone = false, confirmedCardIds = [] } = body;
  if (!isTexts(cardIds) || cardIds.length === 0) return refuse(NO_CARDS);
  if (releaseId !== null && !isText(releaseId)) return refuse(NO_RELEASE);
  if (typeof skipDone !== 'boolean') return refuse('`skipDone` must be true or false.');
  if (!isTexts(confirmedCardIds)) return refuse('`confirmedCardIds` must be a list of card ids.');
  return { ok: true, input: { cardIds, releaseId, skipDone, confirmedCardIds } };
}
