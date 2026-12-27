'use client';

import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Textarea } from '@/components/ui/Textarea';

const STARTERS = ['addField', 'addScreen', 'reword'] as const;
const MAX_ROWS = 8;

const CHIP =
  'inline-flex min-h-(--height-control-28) items-center rounded-(--radius-badge) border border-(--el-border) bg-(--el-page-bg) px-(--spacing-chip-x-8) text-left text-xs font-medium text-(--el-text) hover:bg-(--el-surface) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none';

/** In the composer's place for a person who can read the conversation and may not ask. */
export function ChangeReadOnlyNotice() {
  const t = useTranslations('apps.change');
  return (
    <p
      data-testid="change-read-only"
      className="flex items-start gap-2 text-sm break-words text-(--el-text-secondary)"
    >
      <Lock aria-hidden className="mt-0.5 size-4 shrink-0" />
      {t('readOnly')}
    </p>
  );
}

export interface ChangeComposerProps {
  /** The person may ask for a change. False draws the Read-only notice and no field. */
  canAsk: boolean;
  /** The thread has no turn yet, so the starter prompts are offered. */
  empty: boolean;
  /** Motir has not answered the newest turn, or a send is out. */
  waiting: boolean;
  /** Resolves true when the turn was sent; the draft is kept otherwise. */
  onSend: (text: string) => Promise<boolean>;
}

/**
 * Where a change is described and a question answered. Send is off with nothing typed and
 * until Motir's reply has landed. A starter prompt fills the field and sends nothing. Enter
 * sends and Shift+Enter breaks the line, as in the planning chat.
 */
export function ChangeComposer({ canAsk, empty, waiting, onSend }: ChangeComposerProps) {
  const t = useTranslations('apps.change');
  const fieldId = useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const [draft, setDraft] = useState('');
  if (!canAsk) return <ChangeReadOnlyNotice />;

  const text = draft.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (text === '' || waiting) return;
    void onSend(text).then((sent) => {
      // Cleared only if it is still what was sent: the person may have typed on.
      if (sent) setDraft((current) => (current.trim() === text ? '' : current));
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return;
    // An Enter that confirms an IME candidate belongs to the candidate.
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };
  const prefill = (starter: string) => {
    setDraft(starter);
    fieldRef.current?.focus();
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" data-testid="change-composer">
      {empty ? (
        <div role="group" aria-label={t('starters.label')} className="flex flex-wrap gap-2">
          {STARTERS.map((key) => (
            <button
              key={key}
              type="button"
              className={CHIP}
              onClick={() => prefill(t(`starters.${key}`))}
            >
              {t(`starters.${key}`)}
            </button>
          ))}
        </div>
      ) : null}
      <label htmlFor={fieldId} className="sr-only">
        {t('composer.placeholder')}
      </label>
      <Textarea
        ref={fieldRef}
        id={fieldId}
        autoGrow
        rows={2}
        maxRows={MAX_ROWS}
        value={draft}
        placeholder={t('composer.placeholder')}
        helperText={waiting ? t('composer.sendBusy') : t('composer.helper')}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
      />
      <Button type="submit" size="sm" className="self-end" disabled={text === '' || waiting}>
        {t('composer.send')}
      </Button>
    </form>
  );
}
