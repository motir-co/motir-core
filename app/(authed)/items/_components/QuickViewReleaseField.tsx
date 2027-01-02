'use client';

import { useTranslations } from 'next-intl';
import { NotYetReleasedLine } from '@/components/releases/NotYetReleasedLine';
import { ReleasePicker } from '@/components/releases/ReleasePicker';
import { ReleaseValue } from '@/components/releases/ReleaseValue';
import { readStoredCard, useCardReleaseChange } from '@/components/releases/useCardReleaseChange';
import type { QuickViewData } from '@/lib/dto/quickView';
import type { CardReleaseDto } from '@/lib/dto/releases';
import { EditableRailField, type QuickViewRailEdit } from './QuickViewRailEdit';

// THE RELEASE ROW of the quick view's rail (Story MOTIR-7139 · MOTIR-13915), drawn by
// `design/releases/releases--add-cards.mock.html` panels 2 and 14. A reader who may not
// change it, and a proposal, get the value with no control.

export function QuickViewReleaseField({
  card,
  edit,
}: {
  card: QuickViewData & { release: CardReleaseDto | null };
  edit: QuickViewRailEdit;
}) {
  const t = useTranslations('cardRelease');
  const focusChevron = () =>
    document
      .querySelector<HTMLButtonElement>('[data-rail-field="release"] button[aria-expanded]')
      ?.focus();
  const change = useCardReleaseChange({
    projectKey: card.projectIdentifier,
    card,
    onSaved: async (picked) => {
      const stored = await readStoredCard(card.identifier);
      edit.adopt(
        stored
          ? {
              release: stored.release ?? null,
              // The save can move the card, which changes what its status control offers.
              status: stored.status,
              statusLabel: stored.statusLabel,
              statusCategory: stored.statusCategory,
              readiness: stored.readiness,
            }
          : { release: picked },
        stored?.updatedAt ?? null,
      );
    },
    returnFocus: focusChevron,
    // The quick view is a dialog itself, and the review's backdrop covers it.
    overlayClassName: 'z-50',
  });
  // A finished card joins no release: it can only leave the one it has.
  const done = card.statusCategory === 'done';
  const editable = edit.canEdit && !change.busy && !(done && card.release === null);

  return (
    <EditableRailField
      label={t('field')}
      fieldKey="release"
      edit={edit}
      marker={change.savedMark}
      note={
        <>
          {change.note}
          <NotYetReleasedLine category={card.statusCategory} release={card.release} />
          {change.review}
        </>
      }
      control={
        editable ? (
          <ReleasePicker
            projectKey={card.projectIdentifier}
            value={card.release?.id ?? null}
            current={card.release}
            clearOnly={done}
            autoOpen
            onClose={edit.close}
            onPick={(release) => {
              edit.close();
              focusChevron();
              change.pick(release);
            }}
          />
        ) : undefined
      }
    >
      <ReleaseValue release={card.release} />
    </EditableRailField>
  );
}
