'use client';

import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ReleasePicker, type PickerReleases } from '@/components/releases/ReleasePicker';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import { cn } from '@/lib/utils/cn';

// Where the cards of a release that is being deleted go (Story MOTIR-7139 · MOTIR-13922):
// to another open release, or out of any. The component delete's two choices, as a radio
// group the arrow keys move in. Nothing is chosen for the person but the kind of choice.

export type CardsGoTo = { kind: 'move'; release: ProjectReleaseDto | null } | { kind: 'takeOut' };

const ARROWS = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'];

function Choice({
  on,
  title,
  note,
  disabled,
  onChoose,
  children,
}: {
  on: boolean;
  title: string;
  note: string;
  disabled: boolean;
  onChoose: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        'rounded-(--radius-card) border p-(--spacing-card-padding-12)',
        on ? 'border-(--el-accent) shadow-[0_0_0_1px_var(--el-accent)]' : 'border-(--el-border)',
        disabled && 'opacity-60',
      )}
    >
      <button
        type="button"
        role="radio"
        aria-checked={on}
        tabIndex={on ? 0 : -1}
        disabled={disabled}
        onClick={onChoose}
        className="flex w-full items-start gap-2.5 rounded-(--radius-control) text-left focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
      >
        <span
          aria-hidden
          className={cn(
            'mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border',
            on ? 'border-(--el-accent)' : 'border-(--el-border-strong)',
          )}
        >
          {on ? <span className="size-2 rounded-full bg-(--el-accent)" /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-sans text-sm font-semibold text-(--el-text)">{title}</span>{' '}
          <span className="block font-sans text-xs text-(--el-text-secondary)">{note}</span>
        </span>
      </button>
      {children ? <div className="mt-2 pl-[26px]">{children}</div> : null}
    </div>
  );
}

export function ReleaseCardsChoice({
  projectKey,
  releaseId,
  cards,
  releases,
  canMove,
  goTo,
  disabled,
  onChange,
}: {
  projectKey: string;
  /** The release that goes, which is not offered. */
  releaseId: string;
  cards: number;
  releases: PickerReleases;
  /** False once it is known that no other release is open. */
  canMove: boolean;
  goTo: CardsGoTo;
  disabled: boolean;
  onChange: (next: CardsGoTo) => void;
}) {
  const t = useTranslations('releases.delete');
  const group = useRef<HTMLDivElement>(null);
  const moving = canMove && goTo.kind === 'move';
  const target = goTo.kind === 'move' ? goTo.release : null;

  const onArrow = (event: KeyboardEvent<HTMLDivElement>) => {
    // Only on a choice itself: the picker inside one has its own arrow keys.
    if (!ARROWS.includes(event.key) || !canMove) return;
    if ((event.target as HTMLElement).getAttribute('role') !== 'radio') return;
    event.preventDefault();
    onChange(moving ? { kind: 'takeOut' } : { kind: 'move', release: null });
    const radios = group.current!.querySelectorAll<HTMLElement>('[role="radio"]');
    radios[moving ? 1 : 0]!.focus();
  };

  return (
    <>
      <p className="m-0 text-sm text-(--el-text)">
        {t.rich('inUse', {
          count: cards,
          strong: (chunks) => <strong className="font-semibold">{chunks}</strong>,
        })}
      </p>
      <div
        ref={group}
        role="radiogroup"
        aria-label={t('choice')}
        className="flex flex-col gap-2"
        onKeyDown={onArrow}
      >
        {canMove ? (
          <Choice
            on={moving}
            disabled={disabled}
            title={t('move', { count: cards })}
            note={t('moveNote')}
            onChoose={() => moving || onChange({ kind: 'move', release: null })}
          >
            {moving ? (
              <ReleasePicker
                projectKey={projectKey}
                source={releases}
                excludeId={releaseId}
                clearable={false}
                value={target?.id ?? null}
                placeholder={t('pick')}
                disabled={disabled}
                onPick={(release) => onChange({ kind: 'move', release })}
              />
            ) : null}
          </Choice>
        ) : null}
        <Choice
          on={!moving}
          disabled={disabled}
          title={t('takeOut', { count: cards })}
          note={t('takeOutNote', { count: cards })}
          onChoose={() => onChange({ kind: 'takeOut' })}
        />
      </div>
      {canMove ? null : (
        <p className="m-0 text-xs text-(--el-text-secondary)">{t('onlyTakeOut')}</p>
      )}
    </>
  );
}
