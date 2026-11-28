'use client';

import { forwardRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Copy, Info, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import type { MintedScipUploadCredentialDto } from '@/lib/dto/scipUploadCredentials';
import { UploadRecipeLink } from './UploadRecipeLink';

// THE SHOW-ONCE TOKEN PANEL — the shown phase of an imported repository's Upload
// credentials dialog (Story MOTIR-12262 · MOTIR-12340; design
// `design/repository-set/design-notes.md` §20.7, Panel 5).
//
// ⚠️ THE TOKEN LIVES IN THE DIALOG'S SHOWN PHASE AND NOWHERE ELSE. The dialog holds
// the mint's answer only while this panel is on screen and drops it on `Done`; the
// list row the mint adds carries only what the list route returns. Nothing here
// writes the token to a URL, storage, a cookie, a provider or a log (§20.13).
//
// ⚠️ ITS ONLY WAY OUT IS `Done`, and `Done` enables only once the reader ticks the
// box that says they copied what they need. The dialog draws no close X in this
// phase and ignores Escape and the overlay (§20.2). The panel is the dialog's
// SCROLLING body; `Done` is the dialog's footer, so it stays on screen at any
// viewport height while the panel scrolls (MOTIR-2491). The tick is therefore
// held by the dialog and passed in.

export interface UploadCredentialTokenPanelProps {
  minted: MintedScipUploadCredentialDto;
  /** The repository's `owner/name`. */
  repo: string;
  /** The user-docs guide, or null on a build that publishes no docs. */
  recipeHref: string | null;
  /** Whether the reader ticked that they copied what they need; enables `Done`. */
  understood: boolean;
  onUnderstoodChange: (understood: boolean) => void;
}

type Field = 'token' | 'repositoryId' | 'uploadUrl';
type CopyState = { field: Field; ok: boolean } | null;

const bold = (chunks: ReactNode) => <b className="font-semibold text-(--el-text)">{chunks}</b>;

/** Focus lands on the Token field's Copy button when the phase opens (§20.13). */
export const UploadCredentialTokenPanel = forwardRef<
  HTMLButtonElement,
  UploadCredentialTokenPanelProps
>(function UploadCredentialTokenPanel(
  { minted, repo, recipeHref, understood, onUnderstoodChange },
  tokenCopyRef,
) {
  const t = useTranslations('repositoryUploadCredentials');
  const tc = useTranslations('common');
  const [copied, setCopied] = useState<CopyState>(null);

  const copy = async (field: Field, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied({ field, ok: true });
    } catch {
      setCopied({ field, ok: false });
    }
  };

  const fields: { field: Field; label: string; value: string }[] = [
    { field: 'token', label: t('tokenField'), value: minted.token },
    { field: 'repositoryId', label: t('repositoryIdField'), value: minted.repositoryId },
    { field: 'uploadUrl', label: t('uploadHostField'), value: minted.uploadUrl },
  ];

  return (
    <div className="flex flex-col gap-4" data-element="show-once-token-panel">
      <p className="-mt-2 font-sans text-sm text-(--el-text-secondary)">
        {t.rich('shownLead', { name: minted.name, repo, b: bold })}
      </p>
      <div
        data-element="store-it-yourself-line"
        className="flex gap-3 rounded-(--radius-card) bg-(--el-tint-sky) p-(--spacing-card-padding-12)"
      >
        <Info aria-hidden className="mt-0.5 size-4 shrink-0 text-(--el-info)" />
        <p className="font-sans text-sm text-(--el-text-strong)">{t('storeLine', { repo })}</p>
      </div>
      {fields.map(({ field, label, value }) => {
        const state = copied?.field === field ? copied : null;
        return (
          <div key={field} className="flex flex-col gap-1.5" data-field={field}>
            <span className="font-sans text-sm font-medium text-(--el-text)">{label}</span>
            <div className="flex items-stretch gap-2">
              <code className="min-w-0 flex-1 rounded-(--radius-input) border border-(--el-border) bg-(--el-surface) px-(--spacing-input-x) py-(--spacing-input-y) font-mono text-xs leading-relaxed break-all text-(--el-text)">
                {value}
              </code>
              <Button
                ref={field === 'token' ? tokenCopyRef : undefined}
                type="button"
                variant="secondary"
                aria-label={t('copyLabel', { field: label })}
                onClick={() => void copy(field, value)}
                leftIcon={
                  state?.ok ? (
                    <Check className="size-4 text-(--el-success)" aria-hidden />
                  ) : (
                    <Copy className="size-4" aria-hidden />
                  )
                }
              >
                <span aria-live="polite">
                  {state ? (state.ok ? t('copied') : t('copyFailed')) : t('copy')}
                </span>
              </Button>
            </div>
          </div>
        );
      })}
      <div
        data-element="never-shown-again-warning"
        className="flex gap-3 rounded-(--radius-card) bg-(--el-tint-peach) p-(--spacing-card-padding-12)"
      >
        <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-(--el-warning)" />
        <p className="font-sans text-sm text-(--el-text-strong)">{t('warning')}</p>
      </div>
      <UploadRecipeLink href={recipeHref} />
      <Checkbox
        checked={understood}
        onChange={onUnderstoodChange}
        label={t('understood')}
        labelVisible
        stateLabels={{ checked: tc('checked'), unchecked: tc('notChecked') }}
      />
    </div>
  );
});
