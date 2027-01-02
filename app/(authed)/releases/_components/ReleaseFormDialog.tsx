'use client';

import { useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { DatePicker, FormField, Textarea } from '@motir/design-system';
import { AddWork, type ChosenCard } from '@/components/releases/AddWork';
import {
  ReleaseReview,
  type ReviewAgain,
  type ReviewSave,
} from '@/components/releases/ReleaseReview';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import type { CardReleaseDto, CreateReleaseInput, ProjectReleaseDto } from '@/lib/dto/releases';
import type { Locale } from '@/lib/i18n/locales';
import type { CardReleaseRefusal } from '@/lib/releases/cardReleaseClient';
import { releasesClient, type ReleaseRefusal } from '@/lib/releases/client';
import { RELEASE_VERSION_MAX_LENGTH } from '@/lib/releases/limits';
import { isOpenRelease } from '@/lib/releases/releaseDay';
import { formatDate } from '@/lib/utils/datetime';
import { WriteNotice } from './RoomNotices';

// The create and edit form (Story MOTIR-7138 · MOTIR-13855): one dialog over the room.
// It checks only what it can know on its own, that the version and the date are there.
// Whether the version is free is the server's answer, drawn here. An edit sends the
// CHANGED fields only.
//
// A create can bring existing cards along (Story MOTIR-7139 · MOTIR-13916). Then the create
// button opens the review first, and the release and its cards are saved together. Whatever
// refuses them, everything typed and chosen stays.

type Field = 'version' | 'date';
type Next = CardReleaseDto | ProjectReleaseDto;

/** Why this release takes no cards, and the one to use instead. */
function usePastText(releases: readonly ProjectReleaseDto[] | null) {
  const t = useTranslations('releases.form.work');
  const locale = useLocale() as Locale;
  /** `next` is the server's answer when it gave one; the page's own list may be older. */
  return (next: Next | null | undefined): string => {
    const open =
      next === undefined ? releases && (releases.find((one) => isOpenRelease(one)) ?? null) : next;
    if (open) {
      return t('pastNext', {
        next: open.version,
        date: formatDate(open.releaseDate, locale),
      });
    }
    return t(releases === null && next === undefined ? 'past' : 'pastNone');
  };
}

export function ReleaseFormDialog({
  projectKey,
  release,
  addWork = null,
  onSaved,
  onClose,
  onCloseAutoFocus,
}: {
  projectKey: string;
  /** The release being edited, or null to create one. */
  release: ProjectReleaseDto | null;
  /** What choosing cards takes, or null for a person who may not edit cards. */
  addWork?: { projectId: string; releases: readonly ProjectReleaseDto[] | null } | null;
  onSaved: () => Promise<void>;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useTranslations('releases');
  const id = useId();
  const [version, setVersion] = useState(release?.version ?? '');
  const [date, setDate] = useState<string | null>(release?.releaseDate ?? null);
  const [description, setDescription] = useState(release?.description ?? '');
  const [touched, setTouched] = useState<Record<Field, boolean>>({ version: false, date: false });
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<ReleaseRefusal | null>(null);

  const [chosen, setChosen] = useState<readonly ChosenCard[]>([]);
  const [refusedCards, setRefusedCards] = useState<ReadonlyMap<string, string>>(new Map());
  /** The server's word that the day is over, which the browser's clock may not know yet. */
  const [dayOver, setDayOver] = useState<{ next: CardReleaseDto | null } | null>(null);
  const [review, setReview] = useState<{ again?: ReviewAgain; save: ReviewSave | null } | null>(
    null,
  );
  const createRef = useRef<HTMLButtonElement>(null);
  const tw = useTranslations('releases.form.work');
  const pastText = usePastText(addWork?.releases ?? null);

  const past = dayOver
    ? pastText(dayOver.next)
    : date !== null && !isOpenRelease({ stage: 'planned', releaseDate: date })
      ? pastText(undefined)
      : null;
  const canSubmit =
    version.trim() !== '' && date !== null && !saving && !(past !== null && chosen.length > 0);
  const touch = (field: Field) => setTouched((held) => ({ ...held, [field]: true }));

  const typed = (releaseDate: string): CreateReleaseInput => ({
    version: version.trim(),
    releaseDate,
    description: description.trim() ? description : null,
  });

  /** Say in the form what the cards, or the release they came with, were refused for. */
  const sayRefusal = (
    refused: ReleaseRefusal | Exclude<CardReleaseRefusal, { kind: 'failed' }>,
  ) => {
    setReview(null);
    switch (refused.kind) {
      case 'cardDone':
        return setRefusedCards(new Map(refused.cards.map(({ id }) => [id, tw('refusedDone')])));
      case 'cardGone':
        return setRefusedCards(new Map([[refused.cardId, tw('refusedGone')]]));
      case 'notOpen':
        return setDayOver({ next: refused.nextOpenRelease });
      case 'versionTaken':
      case 'released':
      case 'failed':
        return setRefusal(refused);
      default:
        return setRefusal({ kind: 'refused' });
    }
  };

  const createWithCards = async (releaseDate: string, confirmedCardIds: string[]) => {
    setReview((held) => ({ ...held, save: { kind: 'saving' } }));
    const result = await releasesClient.create(projectKey, {
      ...typed(releaseDate),
      cardIds: chosen.map(({ id }) => id),
      confirmedCardIds,
    });
    if (result.ok) {
      await onSaved();
      onClose();
    } else if (result.refusal.kind === 'failed') {
      setReview((held) => ({ ...held, save: { kind: 'failed' } }));
    } else if (result.refusal.kind === 'moveUnconfirmed') {
      const again = { review: result.refusal.review, confirmed: confirmedCardIds };
      setReview({ again, save: null });
    } else {
      sayRefusal(result.refusal);
    }
  };

  const save = async () => {
    if (!canSubmit || date === null) return;
    const input = typed(date);
    setRefusal(null);
    if (chosen.length > 0) {
      setRefusedCards(new Map());
      setReview({ save: null });
      return;
    }
    setSaving(true);
    const result = release
      ? await releasesClient.update(projectKey, release.id, {
          ...(input.version === release.version ? {} : { version: input.version }),
          ...(input.releaseDate === release.releaseDate ? {} : { releaseDate: input.releaseDate }),
          ...(input.description === release.description ? {} : { description: input.description }),
        })
      : await releasesClient.create(projectKey, input);
    if (!result.ok) {
      setRefusal(result.refusal);
      setSaving(false);
      return;
    }
    await onSaved();
    onClose();
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
      title={release ? t('form.titleEdit', { version: release.version }) : t('create')}
      size="lg"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <form
        noValidate
        data-testid="release-form"
        className="flex min-h-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <Modal.Body>
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              <Input
                label={t('version')}
                value={version}
                disabled={saving}
                autoComplete="off"
                maxLength={RELEASE_VERSION_MAX_LENGTH}
                error={touched.version && !version.trim() ? t('form.requiredVersion') : undefined}
                onChange={(event) => {
                  setVersion(event.target.value);
                  // The answer was about the values it was sent.
                  setRefusal(null);
                }}
                onBlur={() => touch('version')}
              />
              <FormField
                label={t('releaseDate')}
                htmlFor={`${id}-date`}
                error={touched.date && date === null ? t('form.requiredDate') : undefined}
              >
                <div
                  onBlur={(event) => {
                    // Opening the calendar moves the focus into it: that is not leaving the field.
                    if (
                      event.target.id === `${id}-date` &&
                      event.target.getAttribute('aria-expanded') !== 'true'
                    ) {
                      touch('date');
                    }
                  }}
                >
                  <DatePicker
                    id={`${id}-date`}
                    aria-label={t('releaseDate')}
                    value={date}
                    disabled={saving}
                    onChange={(next) => {
                      setDate(next);
                      setDayOver(null);
                      touch('date');
                      setRefusal(null);
                    }}
                    onClose={() => touch('date')}
                  />
                </div>
              </FormField>
            </div>
            <Textarea
              label={t('description')}
              helperText={t('form.descriptionNote')}
              autoGrow
              rows={6}
              maxRows={14}
              value={description}
              disabled={saving}
              onChange={(event) => {
                setDescription(event.target.value);
                setRefusal(null);
              }}
            />
            {addWork && !release ? (
              <AddWork
                projectId={addWork.projectId}
                chosen={chosen}
                refused={refusedCards}
                past={past}
                disabled={saving}
                onAdd={(card) => setChosen((held) => [...held, card])}
                onRemove={(cardId) => {
                  setChosen((held) => held.filter(({ id }) => id !== cardId));
                  setRefusedCards((held) => new Map([...held].filter(([id]) => id !== cardId)));
                }}
              />
            ) : null}
            {refusal ? (
              <WriteNotice
                refusal={refusal}
                failedMessage={t('form.saveFailed')}
                onRetry={() => void save()}
              />
            ) : null}
          </div>
        </Modal.Body>

        <Modal.Footer>
          <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>
            {t('form.cancel')}
          </Button>
          <Button ref={createRef} type="submit" disabled={!canSubmit} loading={saving}>
            {saving ? t('form.saving') : release ? t('form.save') : t('form.create')}
          </Button>
        </Modal.Footer>
        <span role="status" className="sr-only">
          {saving ? t('form.saving') : ''}
        </span>
      </form>
      {review && date !== null ? (
        <ReleaseReview
          projectKey={projectKey}
          cardIds={chosen.map(({ id }) => id)}
          target={{ kind: 'create', version: version.trim(), releaseDate: date }}
          again={review.again}
          save={review.save}
          onConfirm={(confirmed) => void createWithCards(date, confirmed)}
          onCancel={() => setReview(null)}
          onRefused={sayRefusal}
          returnFocus={() => createRef.current?.focus()}
          overlayClassName="z-50"
        />
      ) : null}
    </Modal>
  );
}
