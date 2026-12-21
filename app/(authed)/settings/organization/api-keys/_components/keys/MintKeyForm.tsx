'use client';

import { useId, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { mintSelfServeKeyAction, type MintSelfServeKeyResult } from '../../keysActions';
import { Notice } from '../Notice';
import { ModelPicker, ModelSelectionSummary } from './ModelPicker';
import { modelsForKey } from './modelGroups';
import { SecretReveal } from './SecretReveal';

// THE MINT FORM (MOTIR-12941 · design/api-keys P12–P14). A name is the only thing a
// key needs; an expiry date and a spending limit are optional, and leaving them empty
// means "none". The organization, project and lane are never fields here — the action
// settles them from the session.
//
// THE MODELS (MOTIR-13025). Every provider and model starts selected. Everything
// selected creates an UNRESTRICTED key (no list is sent, so it can use models added
// later); a smaller selection creates a key limited to exactly those model ids; an
// EMPTY selection is refused here and sends nothing — it must never become an
// unrestricted key. When the model list could not be read there is nothing to select
// and the form still creates an unrestricted key.
//
// ⚠️ On a refusal NOTHING is cleared: the person's input stays so they can fix it,
// and no secret exists. The secret appears only in `SecretReveal`, from this
// component's state, and is dropped the moment that dialog closes.

export interface MintModelProvider {
  id: string;
  /** The provider's people-facing name. */
  name: string;
}

export interface MintModelOption {
  id: string;
  /** The price line, already worded for the viewer's locale on the server. */
  price: string;
  /**
   * The provider the model is listed under, or null when motir-ai's price list did
   * not name one (an older deployment): the model is then offered in a group of its own.
   */
  provider: MintModelProvider | null;
}

type Field = 'name' | 'expiresAt' | 'quotaUsd' | 'models';

export function MintKeyForm({
  models,
  modelsUnavailable,
  nameMaxLength,
  canMint,
  termsUrl = null,
}: {
  models: MintModelOption[];
  /** The price list could not be read: the form still creates an all-models key. */
  modelsUnavailable: boolean;
  nameMaxLength: number;
  canMint: boolean;
  /**
   * The published model API terms, or null when none is configured — then no notice
   * renders and minting is unchanged (MOTIR-12485). Resolved on the server; nothing
   * here reads the environment.
   */
  termsUrl?: string | null;
}) {
  const t = useTranslations('apiKeys.keys.mint');
  const tPage = useTranslations('apiKeys');
  const router = useRouter();
  const nameId = useId();
  const modelsErrorId = useId();
  const [name, setName] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [quota, setQuota] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set(models.map((m) => m.id)));
  const [noneSelected, setNoneSelected] = useState(false);
  // No list was read (or it is empty): nothing to choose from, so the key is unrestricted.
  const noList = modelsUnavailable || models.length === 0;
  const [pending, setPending] = useState(false);
  const [fieldError, setFieldError] = useState<Field | null>(null);
  const [refusal, setRefusal] = useState<
    | null
    | { code: 'forbidden' | 'suspended' | 'not_available' | 'unavailable' | 'failed' | 'invalid' }
    | { code: 'cap_reached'; reason: { code: string; message: string } }
  >(null);
  const [secret, setSecret] = useState<string | null>(null);

  function changeSelection(next: Set<string>) {
    setSelected(next);
    setNoneSelected(false);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canMint || pending) return;
    setRefusal(null);
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > nameMaxLength) {
      setFieldError('name');
      return;
    }
    let quotaUsd: number | null = null;
    if (quota.trim() !== '') {
      quotaUsd = Number(quota);
      if (!Number.isFinite(quotaUsd) || quotaUsd <= 0) {
        setFieldError('quotaUsd');
        return;
      }
    }
    // Nothing selected is not "every model": no key, nothing sent.
    if (!noList && !models.some((m) => selected.has(m.id))) {
      setFieldError(null);
      setNoneSelected(true);
      return;
    }
    setFieldError(null);
    setPending(true);
    let result: MintSelfServeKeyResult;
    try {
      result = await mintSelfServeKeyAction({
        name: trimmed,
        expiresOn: expiresOn === '' ? null : expiresOn,
        quotaUsd,
        models: noList ? null : modelsForKey(models, selected),
      });
    } catch {
      result = { ok: false, code: 'failed' };
    }
    setPending(false);
    if (result.ok) {
      setSecret(result.secret);
      setName('');
      setExpiresOn('');
      setQuota('');
      setSelected(new Set(models.map((m) => m.id)));
      setNoneSelected(false);
      router.refresh();
      return;
    }
    if (result.code === 'invalid') {
      setFieldError(result.field === 'request' ? null : result.field);
      setRefusal({ code: 'invalid' });
      return;
    }
    if (result.code === 'cap_reached') {
      setRefusal({ code: 'cap_reached', reason: result.reason });
      return;
    }
    setRefusal({ code: result.code });
    if (result.code === 'suspended') router.refresh();
  }

  const refusalText =
    refusal === null
      ? null
      : refusal.code === 'cap_reached'
        ? t('capReached')
        : refusal.code === 'forbidden'
          ? t('errForbidden')
          : refusal.code === 'suspended'
            ? t('errSuspended')
            : refusal.code === 'not_available'
              ? t('errNotAvailable')
              : refusal.code === 'invalid'
                ? t('errInvalid')
                : refusal.code === 'unavailable'
                  ? t('errUnavailable')
                  : t('errFailed');

  return (
    <>
      <Card
        data-testid="mint-key"
        header={
          <h3 className="font-serif text-base font-semibold text-(--el-text)">{t('title')}</h3>
        }
      >
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" noValidate>
          <div className="grid gap-4 md:grid-cols-3">
            <Input
              id={nameId}
              label={t('nameLabel')}
              value={name}
              maxLength={nameMaxLength}
              placeholder={t('namePlaceholder')}
              helperText={t('nameHelp', { max: nameMaxLength })}
              error={fieldError === 'name' ? t('nameError', { max: nameMaxLength }) : undefined}
              disabled={!canMint || pending}
              onChange={(e) => setName(e.target.value)}
            />
            <Input
              type="date"
              label={t('expiresLabel')}
              value={expiresOn}
              helperText={t('expiresHelp')}
              error={fieldError === 'expiresAt' ? t('expiresError') : undefined}
              disabled={!canMint || pending}
              onChange={(e) => setExpiresOn(e.target.value)}
            />
            <Input
              type="number"
              inputMode="decimal"
              min="0"
              step="any"
              label={t('quotaLabel')}
              value={quota}
              addonStart="$"
              placeholder={t('quotaPlaceholder')}
              helperText={t('quotaHelp')}
              error={fieldError === 'quotaUsd' ? t('quotaError') : undefined}
              disabled={!canMint || pending}
              onChange={(e) => setQuota(e.target.value)}
            />
          </div>

          <fieldset
            className="flex flex-col gap-2"
            disabled={!canMint || pending}
            aria-describedby={noneSelected ? modelsErrorId : undefined}
          >
            <legend className="font-sans text-sm font-medium text-(--el-text)">
              {t('modelsLegend')}
            </legend>
            {noList ? (
              <Notice tone="yellow" role="status" testId="mint-models-unavailable">
                {t('modelsUnavailable')}
              </Notice>
            ) : (
              <>
                <p className="font-sans text-xs text-(--el-text-secondary)">{t('modelsHelp')}</p>
                <ModelPicker
                  models={models}
                  selected={selected}
                  onChange={changeSelection}
                  invalid={noneSelected}
                />
                <ModelSelectionSummary
                  selected={models.filter((m) => selected.has(m.id)).length}
                  total={models.length}
                  invalid={noneSelected}
                  errorId={modelsErrorId}
                />
              </>
            )}
          </fieldset>

          {refusalText ? (
            <Notice
              tone="rose"
              role="alert"
              testId="mint-refusal"
              icon={<TriangleAlert className="h-4 w-4" />}
            >
              <p>{refusalText}</p>
              {refusal?.code === 'cap_reached' ? (
                <p className="font-mono text-xs break-words" data-testid="mint-refusal-reason">
                  {refusal.reason.code}: {refusal.reason.message}
                </p>
              ) : null}
            </Notice>
          ) : null}

          {termsUrl ? (
            <p
              className="font-sans text-xs text-(--el-text-secondary)"
              data-testid="mint-terms-notice"
            >
              {tPage.rich('termsNotice', {
                terms: (chunks) => (
                  <a
                    href={termsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium text-(--el-link) underline underline-offset-2"
                  >
                    {chunks}
                  </a>
                ),
              })}
            </p>
          ) : null}

          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={pending} disabled={!canMint}>
              {pending ? t('creating') : t('create')}
            </Button>
          </div>
        </form>
      </Card>
      {secret !== null ? <SecretReveal secret={secret} onClose={() => setSecret(null)} /> : null}
    </>
  );
}
