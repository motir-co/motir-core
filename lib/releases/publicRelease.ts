import type { CardReleaseDto, ReleaseCardsReviewDto } from '@/lib/dto/releases';

/**
 * A card's release as MCP and REST answer it (Story MOTIR-7139 · MOTIR-13919). Both doors
 * build their answers and their refusals here, so they can't say different things. No id is
 * sent: a release is named by its version, which is unique in its project.
 */

export type PublicCardRelease = Pick<CardReleaseDto, 'version' | 'releaseDate' | 'stage'>;

/** One card of a release change, named. */
export interface PublicReleaseCard {
  key: string;
  title: string;
}

export interface PublicReleaseChange {
  added: PublicReleaseCard[];
  skippedDone: PublicReleaseCard[];
  leaving: (PublicReleaseCard & { release: PublicCardRelease })[];
  keepsStatus: PublicReleaseCard[];
  movesToToDo: PublicReleaseCard[];
  parentsToToDo: PublicReleaseCard[];
  unchanged: PublicReleaseCard[];
  cleared: PublicReleaseCard[];
}

/** Null for a card in no release, and when the read did not ask for it. */
export function presentCardRelease(
  release: CardReleaseDto | null | undefined,
): PublicCardRelease | null {
  if (!release) return null;
  return { version: release.version, releaseDate: release.releaseDate, stage: release.stage };
}

const named = ({ key, title }: PublicReleaseCard): PublicReleaseCard => ({ key, title });

export function presentReleaseChange(review: ReleaseCardsReviewDto): PublicReleaseChange {
  return {
    added: review.added.map(named),
    skippedDone: review.skippedDone.map(named),
    leaving: review.leaving.map((card) => ({
      ...named(card),
      release: presentCardRelease(card.release)!,
    })),
    keepsStatus: review.keepsStatus.map(named),
    movesToToDo: review.movesToToDo.map(named),
    parentsToToDo: review.parentsToToDo.map(named),
    unchanged: review.unchanged.map(named),
    cleared: review.cleared.map(named),
  };
}

/** What a refusal of a release carries beside its code and its sentence. */
export interface ReleaseRefusalFields {
  /** `RELEASE_MOVE_UNCONFIRMED`: what the change would do. */
  releaseChange?: PublicReleaseChange;
  /** `RELEASE_NOT_OPEN`: the project's next open release, or null. */
  nextOpenRelease?: PublicCardRelease | null;
  /** `RELEASE_CARD_DONE`: the done card. */
  card?: PublicReleaseCard;
}

/** Read off the error by its code, so that neither door imports an error class for it. */
export function releaseRefusalFields(err: { code: string }): ReleaseRefusalFields {
  const e = err as {
    code: string;
    review?: ReleaseCardsReviewDto;
    nextOpenRelease?: CardReleaseDto | null;
    cards?: PublicReleaseCard[];
  };
  if (e.code === 'RELEASE_MOVE_UNCONFIRMED' && e.review) {
    return { releaseChange: presentReleaseChange(e.review) };
  }
  if (e.code === 'RELEASE_NOT_OPEN') {
    return { nextOpenRelease: presentCardRelease(e.nextOpenRelease) };
  }
  if (e.code === 'RELEASE_CARD_DONE' && e.cards?.[0]) return { card: named(e.cards[0]) };
  return {};
}
