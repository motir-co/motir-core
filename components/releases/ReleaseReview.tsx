'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { CornerDownRight, Loader2, TriangleAlert } from 'lucide-react';
import { IssueTypeIcon } from '@/components/issues/IssueTypeIcon';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Pill } from '@/components/ui/Pill';
import type { ReleaseCardsReviewDto, ReleaseReviewCardDto } from '@/lib/dto/releases';
import type { IssueType } from '@/lib/issues/parentRules';
import {
  cardReleaseClient,
  type CardReleaseRefusal,
  type CardReleaseResult,
  type ReviewCardReleaseInput,
} from '@/lib/releases/cardReleaseClient';
import { cn } from '@/lib/utils/cn';
import { Failure, Refusal } from './Notices';
import { useRefusalText } from './useRefusalText';

// THE ONE STEP BEFORE A SAVE (Story MOTIR-7139 · MOTIR-13915), drawn by
// `design/releases/releases--add-cards.mock.html` panels 8 to 12 and 14: what a release
// change will do to each card, and the warning about started work. ⚠️ IT NEVER SAVES:
// confirming hands back the cards the person was warned about, and the screen that opened
// it saves and passes back how that went.

/** What the cards are about to get. */
export type ReviewTarget =
  | { kind: 'release'; id: string; version: string }
  | { kind: 'clear' }
  /** A release that is not saved yet. */
  | { kind: 'create'; version: string; releaseDate: string };

/** How the save of the screen that opened the review is going. */
export type ReviewSave =
  | { kind: 'saving' }
  | { kind: 'failed' }
  | { kind: 'refused'; refusal: Exclude<CardReleaseRefusal, { kind: 'failed' }> };

/** Asked again: the review that came with the refusal, and what had been confirmed. */
export interface ReviewAgain {
  review: ReleaseCardsReviewDto;
  confirmed: readonly string[];
}

const changeTo = (target: ReviewTarget): ReviewCardReleaseInput['change'] =>
  target.kind === 'create'
    ? { releaseDate: target.releaseDate }
    : { releaseId: target.kind === 'clear' ? null : target.id };

/** The review, read from the server unless the screen has it already. */
function useReview(
  projectKey: string,
  cardIds: readonly string[],
  target: ReviewTarget,
  given: ReleaseCardsReviewDto | undefined,
) {
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ for: string; result: CardReleaseResult }>();
  const input = JSON.stringify({ cardIds, change: changeTo(target) });
  const wanted = `${attempt}:${projectKey}:${input}`;
  const needed = given === undefined;
  useEffect(() => {
    if (!needed) return;
    let stale = false;
    void cardReleaseClient
      .review(projectKey, JSON.parse(input) as ReviewCardReleaseInput)
      .then((result) => {
        if (!stale) setRead({ for: wanted, result });
      });
    return () => {
      stale = true;
    };
  }, [projectKey, input, needed, wanted]);
  const result: CardReleaseResult | null = given
    ? { ok: true, data: given }
    : read?.for === wanted
      ? read.result
      : null;
  return { result, retry: () => setAttempt((n) => n + 1) };
}

type Cards = readonly ReleaseReviewCardDto[];

function CardLine({
  card,
  nested = false,
  strong = false,
  end,
}: {
  card: ReleaseReviewCardDto;
  nested?: boolean;
  strong?: boolean;
  end?: ReactNode;
}) {
  return (
    <div className={cn('flex min-w-0 items-start gap-2 py-1 text-sm leading-5', nested && 'pl-6')}>
      <IssueTypeIcon type={card.kind as IssueType} className="mt-0.5 size-4 shrink-0" />
      <span
        className={cn(
          'shrink-0 font-mono text-xs leading-5',
          strong ? 'text-(--el-text-strong)' : 'text-(--el-text-secondary)',
        )}
      >
        {card.key}
      </span>
      <span
        className={cn(
          'min-w-0 flex-1 break-words',
          strong ? 'text-(--el-text-strong)' : 'text-(--el-text)',
        )}
      >
        {card.title}
      </span>
      {end ? <span className="shrink-0">{end}</span> : null}
    </div>
  );
}

/** One group's cards, the ones a picked parent brings under it, or under its name. */
function CardTree({
  cards,
  keyOf,
  strong = false,
  end,
}: {
  cards: Cards;
  /** The key of a picked parent that is not in this group. */
  keyOf: ReadonlyMap<string, string>;
  strong?: boolean;
  end?: (card: ReleaseReviewCardDto) => ReactNode;
}) {
  const t = useTranslations('cardRelease.review');
  const here = new Set(cards.map(({ id }) => id));
  const under = new Map<string, ReleaseReviewCardDto[]>();
  for (const card of cards) {
    if (!card.pickedParentId) continue;
    under.set(card.pickedParentId, [...(under.get(card.pickedParentId) ?? []), card]);
  }
  const brought = (parentId: string) => (
    <ul className="m-0 list-none p-0">
      {under.get(parentId)!.map((card) => (
        <li key={card.id}>
          <CardLine card={card} nested strong={strong} end={end?.(card)} />
        </li>
      ))}
    </ul>
  );
  return (
    <ul className="m-0 list-none p-0">
      {cards
        .filter((card) => !card.pickedParentId)
        .map((card) => (
          <li key={card.id}>
            <CardLine card={card} strong={strong} end={end?.(card)} />
            {under.has(card.id) ? brought(card.id) : null}
          </li>
        ))}
      {[...under.keys()]
        // A picked parent that itself comes with another is one of that one's children.
        .filter((id) => !here.has(id) || cards.some((c) => c.id === id && c.pickedParentId))
        .map((id) => (
          <li key={`with-${id}`}>
            <p
              className={cn(
                'm-0 flex items-center gap-1.5 py-1 text-xs',
                strong ? 'text-(--el-text-strong)' : 'text-(--el-text-secondary)',
              )}
            >
              <CornerDownRight className="size-3.5 shrink-0" aria-hidden />
              {t('comesWith', { key: keyOf.get(id) ?? '' })}
            </p>
            {brought(id)}
          </li>
        ))}
    </ul>
  );
}

function Group({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="border-t border-(--el-border-soft) pt-3">
      <h3 id={id} className="m-0 font-sans text-sm font-semibold text-(--el-text)">
        {title}
      </h3>
      {note ? <p className="m-0 mt-0.5 text-xs text-(--el-text-secondary)">{note}</p> : null}
      <div className="mt-1">{children}</div>
    </section>
  );
}

/** Started work that goes back to To Do: the first thing read, and announced. */
function Warning({
  review,
  keyOf,
  fresh,
}: {
  review: ReleaseCardsReviewDto;
  keyOf: ReadonlyMap<string, string>;
  /** When asked again: the cards that were not in the warning the person confirmed. */
  fresh: ReadonlySet<string> | null;
}) {
  const t = useTranslations('cardRelease.warning');
  const count = review.movesToToDo.length;
  return (
    <section
      role="alert"
      data-testid="release-review-warning"
      className="rounded-(--radius-card) border border-(--el-border-soft) bg-(--el-tint-yellow) p-(--spacing-card-padding-12) text-(--el-text-strong)"
    >
      {fresh && fresh.size > 0 ? (
        <p className="m-0 mb-2 text-sm">{t('again', { count: fresh.size })}</p>
      ) : null}
      <h3 className="m-0 flex items-start gap-2 font-sans text-sm font-semibold">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        {t('title', { count })}
      </h3>
      <p className="m-0 mt-1 text-sm leading-relaxed">{t('body', { count })}</p>
      <div className="mt-2">
        <CardTree
          cards={review.movesToToDo}
          keyOf={keyOf}
          strong
          end={(card) => (fresh?.has(card.id) ? <Pill tone="neutral">{t('new')}</Pill> : null)}
        />
      </div>
      {review.parentsToToDo.length > 0 ? (
        <>
          <h4 className="m-0 mt-3 font-sans text-sm font-semibold">
            {t('parents', { count: review.parentsToToDo.length })}
          </h4>
          <CardTree
            cards={review.parentsToToDo.map((card) => ({ ...card, pickedParentId: null }))}
            keyOf={keyOf}
            strong
          />
        </>
      ) : null}
    </section>
  );
}

export interface ReleaseReviewProps {
  projectKey: string;
  /** The picked cards. What comes with them is the review's to say. */
  cardIds: readonly string[];
  target: ReviewTarget;
  /** Picked cards that are done are skipped. Without it, one of them refuses the change. */
  skipDone?: boolean;
  /** The review, when the screen has read it already. */
  review?: ReleaseCardsReviewDto;
  /** The save was refused because more started cards would move: the person is asked again. */
  again?: ReviewAgain;
  save?: ReviewSave | null;
  /** The cards the warning named as going back to To Do: every one, or none. */
  onConfirm: (confirmedCardIds: string[]) => void;
  onCancel: () => void;
  /** Takes a refusal the review was answered with, for a screen that says it in its own place. */
  onRefused?: (refusal: Exclude<CardReleaseRefusal, { kind: 'failed' }>) => void;
  /** Puts the focus back on what opened the review. */
  returnFocus?: () => void;
  /** `z-50` over another dialog, so its backdrop covers that one. */
  overlayClassName?: string;
}

export function ReleaseReview({
  projectKey,
  cardIds,
  target,
  skipDone = false,
  review: given,
  again,
  save = null,
  onConfirm,
  onCancel,
  onRefused,
  returnFocus,
  overlayClassName,
}: ReleaseReviewProps) {
  const t = useTranslations('cardRelease.review');
  const tf = useTranslations('releases.form');
  const tc = useTranslations('common');
  const refusalText = useRefusalText();
  const { result, retry } = useReview(projectKey, cardIds, target, again?.review ?? given);

  // One press is one save: the second of a double press comes before `save` says so.
  const sent = useRef(false);
  useEffect(() => {
    if (save?.kind !== 'saving') sent.current = false;
  }, [save, again]);

  const version = target.kind === 'clear' ? '' : target.version;
  const clearing = target.kind === 'clear';
  const saving = save?.kind === 'saving';
  const read = result?.ok ? result.data : null;

  const refusal = ((): Exclude<CardReleaseRefusal, { kind: 'failed' }> | null => {
    if (save?.kind === 'refused') return save.refusal;
    if (result && !result.ok) return result.refusal.kind === 'failed' ? null : result.refusal;
    if (!read || clearing) return null;
    const picked = new Set(cardIds);
    const done = read.skippedDone.filter((card) => picked.has(card.id));
    if (done.length === 0 || (skipDone && done.length < picked.size)) return null;
    return { kind: 'cardDone', code: 'RELEASE_CARD_DONE', cards: done };
  })();
  const handedOver = useRef(false);
  useEffect(() => {
    if (!onRefused || !refusal || handedOver.current) return;
    handedOver.current = true;
    onRefused(refusal);
  });
  const unread = result !== null && !result.ok && result.refusal.kind === 'failed';
  const review = refusal ? null : read;

  const changes = review ? review.added.length + review.cleared.length : 0;
  const moves = review ? review.movesToToDo.map(({ id }) => id) : [];
  const keyOf = new Map(
    review
      ? Object.values(review)
          .flat()
          .map((card: ReleaseReviewCardDto) => [card.id, card.key] as const)
      : [],
  );
  const fresh = again ? new Set(moves.filter((id) => !again.confirmed.includes(id))) : null;

  const confirm = () => {
    if (sent.current || saving) return;
    sent.current = true;
    onConfirm(moves);
  };
  const confirmLabel =
    moves.length > 0
      ? t(target.kind === 'create' ? 'confirmMoveCreate' : 'confirmMoveAdd', {
          count: moves.length,
        })
      : target.kind === 'create'
        ? tf('create')
        : t(clearing ? 'confirmClear' : 'confirmAdd', { count: changes });

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !saving) onCancel();
      }}
      size="lg"
      overlayClassName={overlayClassName}
      title={
        clearing
          ? t('titleClear')
          : t(target.kind === 'create' ? 'titleCreate' : 'titleAdd', { version })
      }
      description={changes > 0 ? t('lead') : undefined}
      onCloseAutoFocus={
        returnFocus
          ? (event) => {
              event.preventDefault();
              returnFocus();
            }
          : undefined
      }
    >
      <Modal.Body className="gap-4">
        {result === null ? (
          <p
            role="status"
            className="m-0 flex items-center gap-2 py-4 text-sm text-(--el-text-secondary)"
          >
            <Loader2 className="size-4 animate-spin" aria-hidden />
            {t('reading')}
          </p>
        ) : null}
        {unread && !refusal ? <Failure onRetry={retry}>{t('readFailed')}</Failure> : null}
        {refusal && !onRefused ? (
          <Refusal>{refusalText(refusal, { version, picked: cardIds.length })}</Refusal>
        ) : null}
        {review && moves.length > 0 ? (
          <Warning review={review} keyOf={keyOf} fresh={fresh} />
        ) : null}
        {review && changes === 0 ? (
          <p className="m-0 text-sm text-(--el-text)">
            {review.skippedDone.length > 0
              ? t('nothingLeft')
              : clearing
                ? t('nothingToClear', { count: review.unchanged.length })
                : t('nothingToAdd', { count: review.unchanged.length, version })}
          </p>
        ) : null}
        {review && review.added.length > 0 ? (
          <Group title={t('added', { count: review.added.length })}>
            <CardTree cards={review.added} keyOf={keyOf} />
          </Group>
        ) : null}
        {review && review.cleared.length > 0 ? (
          <Group title={t('cleared', { count: review.cleared.length })}>
            <CardTree cards={review.cleared} keyOf={keyOf} />
          </Group>
        ) : null}
        {review && review.leaving.length > 0 ? (
          <Group title={t('leaving', { count: review.leaving.length })}>
            <CardTree
              cards={review.leaving}
              keyOf={keyOf}
              end={(card) => (
                <span className="text-xs leading-5 text-(--el-text-secondary)">
                  {t('from', {
                    version: review.leaving.find(({ id }) => id === card.id)!.release.version,
                  })}
                </span>
              )}
            />
          </Group>
        ) : null}
        {review && review.keepsStatus.length > 0 ? (
          <Group
            title={t('keepsStatus', { count: review.keepsStatus.length })}
            note={t('keepsStatusNote')}
          >
            <CardTree cards={review.keepsStatus} keyOf={keyOf} />
          </Group>
        ) : null}
        {review && review.skippedDone.length > 0 ? (
          <Group
            title={t(clearing ? 'skippedClear' : 'skipped', { count: review.skippedDone.length })}
          >
            <CardTree cards={review.skippedDone} keyOf={keyOf} />
          </Group>
        ) : null}
        {review && review.unchanged.length > 0 ? (
          <Group
            title={t(clearing ? 'unchangedClear' : 'unchanged', {
              count: review.unchanged.length,
              version,
            })}
          >
            <CardTree cards={review.unchanged} keyOf={keyOf} />
          </Group>
        ) : null}
      </Modal.Body>
      {save?.kind === 'failed' ? (
        <div className="mt-3">
          <Failure onRetry={confirm}>
            {target.kind === 'create' ? tf('saveFailed') : t('saveFailed')}
          </Failure>
        </div>
      ) : null}
      <Modal.Footer className="flex-wrap">
        {changes > 0 ? (
          <>
            <Button type="button" variant="secondary" disabled={saving} onClick={onCancel}>
              {tf('cancel')}
            </Button>
            <Button
              type="button"
              loading={saving}
              disabled={saving || save?.kind === 'failed'}
              onClick={confirm}
            >
              {saving ? tf('saving') : confirmLabel}
            </Button>
          </>
        ) : (
          <Button type="button" variant="secondary" onClick={onCancel}>
            {result === null || unread ? tf('cancel') : tc('close')}
          </Button>
        )}
      </Modal.Footer>
      <span role="status" className="sr-only">
        {saving ? tf('saving') : ''}
      </span>
    </Modal>
  );
}
