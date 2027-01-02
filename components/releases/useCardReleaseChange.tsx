'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import type { CardReleaseDto, ReleaseCardsReviewDto } from '@/lib/dto/releases';
import type { QuickViewData } from '@/lib/dto/quickView';
import { cardReleaseClient, type CardReleaseRefusal } from '@/lib/releases/cardReleaseClient';
import { Failure, Refusal } from './Notices';
import { ReleaseReview, type ReviewAgain, type ReviewSave } from './ReleaseReview';
import { useRefusalText } from './useRefusalText';

// CHANGING ONE CARD'S RELEASE ON THE CARD (Story MOTIR-7139 · MOTIR-13915), for its page
// and its quick view: `design/releases/releases--add-cards.mock.html` panels 1, 2 and 14.
//
// ⚠️ NOTHING IS SHOWN AHEAD OF THE SAVE, unlike the fields beside it: one save can also
// change the status, the children and the approval, and a refusal would have to take all
// of that back on screen.

type Step =
  | { at: 'rest' }
  /** Asked or saved with no review on screen. */
  | { at: 'working' }
  | { at: 'failed'; choice: CardReleaseDto | null }
  | {
      at: 'refused';
      choice: CardReleaseDto | null;
      refusal: Exclude<CardReleaseRefusal, { kind: 'failed' }>;
    }
  | {
      at: 'asking';
      choice: CardReleaseDto | null;
      review: ReleaseCardsReviewDto;
      again?: ReviewAgain;
      save: ReviewSave | null;
    };

/** How long the check stays, as on the quick view's other fields. */
const SAVED_MS = 2000;

/** Whether the person has to read the review before the change is saved. */
function reachesFurther(review: ReleaseCardsReviewDto, cardId: string): boolean {
  return (
    [...review.added, ...review.cleared].some(({ id }) => id !== cardId) ||
    review.skippedDone.length > 0 ||
    review.movesToToDo.length > 0 ||
    review.keepsStatus.length > 0
  );
}

/**
 * The card as it is stored now. One release save can move its status too, so what the card
 * shows afterwards is read and never worked out here. Null when it can't be read.
 */
export async function readStoredCard(key: string): Promise<QuickViewData | null> {
  try {
    const res = await fetch(`/api/work-items/peek?key=${encodeURIComponent(key)}`);
    return res.ok ? ((await res.json()) as QuickViewData) : null;
  } catch {
    return null;
  }
}

export interface CardReleaseChange {
  /** A change is being asked about or saved, so no other one starts. */
  busy: boolean;
  /** Ask about the picked release and save it, or open the review first. */
  pick: (release: CardReleaseDto | null) => void;
  /** Beside the field's label once a change is saved. */
  savedMark: ReactNode;
  /** Under the value: in flight, or why the old value is still there. */
  note: ReactNode;
  /** The review, while it is open. */
  review: ReactNode;
}

export function useCardReleaseChange({
  projectKey,
  card,
  onSaved,
  returnFocus,
  overlayClassName,
}: {
  projectKey: string;
  card: { id: string; release: CardReleaseDto | null };
  /** The change is stored: bring the screen up to date, and the old value goes when it is. */
  onSaved: (release: CardReleaseDto | null) => Promise<void>;
  returnFocus: () => void;
  overlayClassName?: string;
}): CardReleaseChange {
  const t = useTranslations('cardRelease');
  const tv = useTranslations('issueViews');
  const refusalText = useRefusalText();
  const [step, setStep] = useState<Step>({ at: 'rest' });
  const [saved, setSaved] = useState(false);
  const busy = step.at === 'working' || step.at === 'asking';

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), SAVED_MS);
    return () => clearTimeout(timer);
  }, [saved]);

  // The answers of a card that is no longer on screen are dropped.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  const move = (next: Step) => {
    if (!gone.current) setStep(next);
  };

  async function save(
    choice: CardReleaseDto | null,
    confirmed: string[],
    asked?: ReleaseCardsReviewDto,
  ) {
    move(
      asked ? { at: 'asking', choice, review: asked, save: { kind: 'saving' } } : { at: 'working' },
    );
    const result = await cardReleaseClient.save(projectKey, {
      cardIds: [card.id],
      releaseId: choice?.id ?? null,
      confirmedCardIds: confirmed,
    });
    if (result.ok) {
      await onSaved(choice);
      move({ at: 'rest' });
      if (!gone.current) setSaved(true);
      return;
    }
    const { refusal } = result;
    if (refusal.kind === 'moveUnconfirmed') {
      const { review } = refusal;
      // With no review read before, this is the first warning and not a second one.
      move({
        at: 'asking',
        choice,
        review,
        save: null,
        ...(asked ? { again: { review, confirmed } } : {}),
      });
    } else if (refusal.kind === 'failed') {
      move(
        asked
          ? { at: 'asking', choice, review: asked, save: { kind: 'failed' } }
          : { at: 'failed', choice },
      );
    } else {
      move(
        asked
          ? { at: 'asking', choice, review: asked, save: { kind: 'refused', refusal } }
          : { at: 'refused', choice, refusal },
      );
    }
  }

  async function change(choice: CardReleaseDto | null) {
    setSaved(false);
    move({ at: 'working' });
    const result = await cardReleaseClient.review(projectKey, {
      cardIds: [card.id],
      change: { releaseId: choice?.id ?? null },
    });
    if (!result.ok) {
      const { refusal } = result;
      move(
        refusal.kind === 'failed' ? { at: 'failed', choice } : { at: 'refused', choice, refusal },
      );
      return;
    }
    const review = result.data;
    const done = choice ? review.skippedDone.filter(({ id }) => id === card.id) : [];
    if (done.length > 0) {
      move({
        at: 'refused',
        choice,
        refusal: { kind: 'cardDone', code: 'RELEASE_CARD_DONE', cards: done },
      });
    } else if (reachesFurther(review, card.id)) {
      move({ at: 'asking', choice, review, save: null });
    } else {
      await save(choice, []);
    }
  }

  return {
    busy,
    pick: (release) => {
      if (busy) return;
      // Already so: there is nothing to change.
      if ((release?.id ?? null) === (card.release?.id ?? null)) {
        setStep({ at: 'rest' });
        return;
      }
      void change(release);
    },
    savedMark: saved ? (
      <span role="status" className="inline-flex text-(--el-success)">
        <Check className="h-3.5 w-3.5" aria-hidden />
        <span className="sr-only">{tv('quickViewFieldSaved')}</span>
      </span>
    ) : null,
    note:
      step.at === 'working' ? (
        <span
          className="mt-1.5 block h-0.5 overflow-hidden rounded-full bg-(--el-border-soft)"
          role="status"
        >
          <span className="block h-full w-2/5 animate-pulse rounded-full bg-(--el-accent)" />
          <span className="sr-only">{tv('quickViewFieldSaving')}</span>
        </span>
      ) : step.at === 'failed' ? (
        <div className="mt-2">
          <Failure onRetry={() => void change(step.choice)}>{t('saveFailed')}</Failure>
        </div>
      ) : step.at === 'refused' ? (
        <div className="mt-2">
          <Refusal>
            {refusalText(step.refusal, { version: step.choice?.version ?? '', picked: 1 })}
          </Refusal>
        </div>
      ) : null,
    review:
      step.at === 'asking' ? (
        <ReleaseReview
          projectKey={projectKey}
          cardIds={[card.id]}
          target={
            step.choice
              ? { kind: 'release', id: step.choice.id, version: step.choice.version }
              : { kind: 'clear' }
          }
          review={step.review}
          again={step.again}
          save={step.save}
          onConfirm={(confirmed) => void save(step.choice, confirmed, step.review)}
          onCancel={() => setStep({ at: 'rest' })}
          returnFocus={returnFocus}
          overlayClassName={overlayClassName}
        />
      ) : null,
  };
}
