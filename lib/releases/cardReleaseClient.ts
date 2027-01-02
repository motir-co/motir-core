import type {
  CardReleaseDto,
  ReleaseCardsReviewDto,
  ReleaseReviewCardDto,
} from '@/lib/dto/releases';

// The thin client over a card's release (Story MOTIR-7139 · MOTIR-13915), for one card or
// many. Browser-safe: it imports types only. Each call answers a result rather than
// throwing, and a refusal comes back typed, so a screen draws its own sentence.

export type CardReleaseRefusal =
  /** The release takes no cards. `nextOpenRelease` is the one to suggest, if any. */
  | { kind: 'notOpen'; code: 'RELEASE_NOT_OPEN'; nextOpenRelease: CardReleaseDto | null }
  | {
      kind: 'cardDone';
      code: 'RELEASE_CARD_DONE';
      cards: Pick<ReleaseReviewCardDto, 'id' | 'key' | 'title'>[];
    }
  /** Started cards the person was not warned about would go back to To Do. */
  | { kind: 'moveUnconfirmed'; code: 'RELEASE_MOVE_UNCONFIRMED'; review: ReleaseCardsReviewDto }
  | { kind: 'gone'; code: 'RELEASE_NOT_FOUND' }
  /** A picked card that is not there any more, or never was in this project. */
  | { kind: 'cardGone'; code: 'WORK_ITEM_NOT_FOUND'; cardId: string }
  /** Any other typed refusal: the same attempt is refused again. */
  | { kind: 'refused'; code: string }
  /** Nothing answered, or the server failed: a second attempt could succeed. */
  | { kind: 'failed' };

export type CardReleaseResult =
  | { ok: true; data: ReleaseCardsReviewDto }
  | { ok: false; refusal: CardReleaseRefusal };

export interface ReviewCardReleaseInput {
  cardIds: readonly string[];
  /** A release, clearing, or the day of a release that is not saved yet. */
  change: { releaseId: string | null } | { releaseDate: string };
}

export interface SaveCardReleaseInput {
  cardIds: readonly string[];
  releaseId: string | null;
  /** Skip picked cards that are done instead of being refused. */
  skipDone?: boolean;
  /** The cards the person was told would go back to To Do. */
  confirmedCardIds?: readonly string[];
}

const FAILED: CardReleaseResult = { ok: false, refusal: { kind: 'failed' } };

/** What a refused answer says about the cards or their release. */
export function cardRefusalOf(
  res: Response,
  body: Record<string, unknown> | null,
): CardReleaseRefusal {
  const code = body?.code;
  if (typeof code !== 'string' || res.status >= 500) return { kind: 'failed' };
  switch (code) {
    case 'RELEASE_NOT_OPEN':
      return {
        kind: 'notOpen',
        code,
        nextOpenRelease: (body!.nextOpenRelease ?? null) as CardReleaseDto | null,
      };
    case 'RELEASE_CARD_DONE':
      return {
        kind: 'cardDone',
        code,
        cards: body!.cards as Pick<ReleaseReviewCardDto, 'id' | 'key' | 'title'>[],
      };
    case 'RELEASE_MOVE_UNCONFIRMED':
      return { kind: 'moveUnconfirmed', code, review: body!.review as ReleaseCardsReviewDto };
    case 'RELEASE_NOT_FOUND':
      return { kind: 'gone', code };
    case 'WORK_ITEM_NOT_FOUND':
      return { kind: 'cardGone', code, cardId: String(body!.cardId) };
    default:
      return { kind: 'refused', code };
  }
}

async function post(projectKey: string, path: string, body: object): Promise<CardReleaseResult> {
  try {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectKey)}/card-releases${path}`,
      {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      return { ok: false, refusal: cardRefusalOf(res, body) };
    }
    return { ok: true, data: (await res.json()) as ReleaseCardsReviewDto };
  } catch {
    return FAILED;
  }
}

export const cardReleaseClient = {
  /** What the change would do. Nothing is saved. */
  review: (projectKey: string, { cardIds, change }: ReviewCardReleaseInput) =>
    post(projectKey, '/review', { cardIds, ...change }),
  /** Save it: everything, or nothing. */
  save: (projectKey: string, input: SaveCardReleaseInput) => post(projectKey, '', input),
};
