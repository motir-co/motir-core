'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { PackageCheck } from 'lucide-react';
import { useToast } from '@/components/ui/Toast';
import type { ReleaseCardsReviewDto } from '@/lib/dto/releases';
import { cardReleaseClient } from '@/lib/releases/cardReleaseClient';
import { ReleasePicker } from './ReleasePicker';
import {
  ReleaseReview,
  type ReviewAgain,
  type ReviewSave,
  type ReviewTarget,
} from './ReleaseReview';

// SETTING ONE RELEASE ON A SELECTION (Story MOTIR-7139 · MOTIR-13917), for the bar over
// the items list and the backlog's: pick, read the review, confirm, and the message that
// says what was saved. Drawn by `design/releases/releases--add-cards.mock.html` panels 6,
// 7 and 13.
//
// ⚠️ A SELECTION IS ALWAYS REVIEWED, also when one card is ticked. And nothing is shown
// ahead of the save: only its answer knows what was added, skipped or moved.

/** How many skipped cards the message names before it counts the rest. */
const NAMED = 5;

type Choice = Exclude<ReviewTarget, { kind: 'create' }>;

export function SelectionReleaseAction({
  projectKey,
  cardIds,
  onSaved,
  focusAfterSave,
}: {
  projectKey: string;
  cardIds: readonly string[];
  /** It is stored: empty the selection, and show what is true now. */
  onSaved: (saved: ReleaseCardsReviewDto) => void;
  /** The bar goes with the selection, so the focus needs another place. */
  focusAfterSave: () => void;
}) {
  const t = useTranslations('cardRelease');
  const { toast } = useToast();
  const [choice, setChoice] = useState<Choice | null>(null);
  const [save, setSave] = useState<ReviewSave | null>(null);
  const [again, setAgain] = useState<ReviewAgain>();
  // What is open can have changed while the review was up, so the picker reads it again.
  const [readAgain, setReadAgain] = useState(0);
  const control = useRef<HTMLSpanElement>(null);

  const ask = (next: Choice | null) => {
    setChoice(next);
    setSave(null);
    setAgain(undefined);
  };

  async function confirm(target: Choice, confirmed: string[]) {
    setSave({ kind: 'saving' });
    const result = await cardReleaseClient.save(projectKey, {
      cardIds,
      releaseId: target.kind === 'clear' ? null : target.id,
      skipDone: true,
      confirmedCardIds: confirmed,
    });
    if (!result.ok) {
      const { refusal } = result;
      if (refusal.kind === 'moveUnconfirmed') {
        setSave(null);
        setAgain({ review: refusal.review, confirmed });
      } else {
        setSave(refusal.kind === 'failed' ? { kind: 'failed' } : { kind: 'refused', refusal });
      }
      return;
    }
    const { added, cleared, skippedDone } = result.data;
    toast({
      variant: 'success',
      title:
        target.kind === 'clear'
          ? t('saved.cleared', { count: cleared.length })
          : t('saved.added', { count: added.length, version: target.version }),
      description:
        skippedDone.length > 0
          ? t('saved.skipped', {
              keys: skippedDone
                .slice(0, NAMED)
                .map(({ key }) => key)
                .join(', '),
              more: Math.max(0, skippedDone.length - NAMED),
            })
          : undefined,
    });
    ask(null);
    onSaved(result.data);
  }

  return (
    <span ref={control} className="inline-flex">
      <ReleasePicker
        projectKey={projectKey}
        value={null}
        trigger={{ icon: <PackageCheck className="h-4 w-4" aria-hidden />, label: t('action') }}
        readAgain={readAgain}
        onPick={(release) =>
          ask(
            release
              ? { kind: 'release', id: release.id, version: release.version }
              : { kind: 'clear' },
          )
        }
      />
      {choice ? (
        <ReleaseReview
          projectKey={projectKey}
          cardIds={cardIds}
          target={choice}
          skipDone
          again={again}
          save={save}
          onConfirm={(confirmed) => void confirm(choice, confirmed)}
          onCancel={() => {
            ask(null);
            setReadAgain((n) => n + 1);
          }}
          returnFocus={() => {
            const opener = control.current?.querySelector<HTMLElement>(
              'button[aria-haspopup="listbox"]',
            );
            if (opener) opener.focus();
            else focusAfterSave();
          }}
        />
      ) : null}
    </span>
  );
}
