'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { DatePicker, FormField, Textarea } from '@motir/design-system';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import type { CreateReleaseInput, ProjectReleaseDto } from '@/lib/dto/releases';
import { releasesClient, type ReleaseRefusal } from '@/lib/releases/client';
import { RELEASE_VERSION_MAX_LENGTH } from '@/lib/releases/limits';
import { WriteNotice } from './RoomNotices';

// The create and edit form (Story MOTIR-7138 · MOTIR-13855): one dialog over the room.
// It checks only what it can know on its own, that the version and the date are there.
// Whether the version is free is the server's answer, drawn here. An edit sends the
// CHANGED fields only.

type Field = 'version' | 'date';

export function ReleaseFormDialog({
  projectKey,
  release,
  onSaved,
  onClose,
  onCloseAutoFocus,
}: {
  projectKey: string;
  /** The release being edited, or null to create one. */
  release: ProjectReleaseDto | null;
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

  const canSubmit = version.trim() !== '' && date !== null && !saving;
  const touch = (field: Field) => setTouched((held) => ({ ...held, [field]: true }));

  const save = async () => {
    if (version.trim() === '' || date === null || saving) return;
    const input: CreateReleaseInput = {
      version: version.trim(),
      releaseDate: date,
      description: description.trim() ? description : null,
    };
    setRefusal(null);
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
          <Button type="submit" disabled={!canSubmit} loading={saving}>
            {saving ? t('form.saving') : release ? t('form.save') : t('form.create')}
          </Button>
        </Modal.Footer>
        <span role="status" className="sr-only">
          {saving ? t('form.saving') : ''}
        </span>
      </form>
    </Modal>
  );
}
