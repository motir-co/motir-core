'use client';

import { useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { RefreshCw, X } from 'lucide-react';
import { IssueTypeIcon } from '@/components/issues/IssueTypeIcon';
import { Button } from '@/components/ui/Button';
import { Combobox } from '@/components/ui/Combobox';
import type { WorkItemMentionCandidate } from '@/components/ui/markdownEditorMentions';
import { Pill } from '@/components/ui/Pill';
import { TARGET_SEARCH_DEBOUNCE_MS } from '@/lib/hooks/useWorkItemTargetSearch';
import type { IssueType } from '@/lib/issues/parentRules';
import { searchWorkItemMentions } from '@/lib/mentions/workItemMentionSearch';
import { cn } from '@/lib/utils/cn';
import { QUICK_SEARCH_MIN_QUERY_LENGTH } from '@/lib/workItems/quickSearch';
import { Refusal } from './Notices';

// The part of the create form that brings existing cards into the release (Story
// MOTIR-7139 · MOTIR-13916), drawn by `design/releases/releases--add-cards.mock.html`
// panels 4 and 5. The form holds what was chosen; this part holds the search alone.

export type ChosenCard = Pick<WorkItemMentionCandidate, 'id' | 'identifier' | 'title' | 'kind'>;

/** The product's one card search, kept to this project. A failure is told from no match. */
function useCardSearch(projectId: string, typed: string) {
  const query = typed.trim();
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{
    for: string;
    found: WorkItemMentionCandidate[] | null;
  }>();
  const wanted = `${attempt}:${query}`;
  const tooShort = query.length < QUICK_SEARCH_MIN_QUERY_LENGTH;
  useEffect(() => {
    if (tooShort) return;
    let stale = false;
    const answered = (found: WorkItemMentionCandidate[] | null) => {
      if (!stale) setAnswer({ for: wanted, found });
    };
    const timer = setTimeout(() => {
      searchWorkItemMentions(query, { projectId, throwOnError: true }).then(answered, () =>
        answered(null),
      );
    }, TARGET_SEARCH_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [projectId, query, tooShort, wanted]);
  return {
    state: tooShort
      ? ('start' as const)
      : answer?.for !== wanted
        ? ('searching' as const)
        : answer.found
          ? ('ready' as const)
          : ('failed' as const),
    found: (!tooShort && answer?.for === wanted && answer.found) || [],
    retry: () => setAttempt((n) => n + 1),
  };
}

export function AddWork({
  projectId,
  chosen,
  refused,
  past,
  disabled,
  onAdd,
  onRemove,
}: {
  projectId: string;
  chosen: readonly ChosenCard[];
  /** Why a chosen card can't be added, by its id. */
  refused: ReadonlyMap<string, string>;
  /** Why a release on the typed day takes no cards, or null when it does. */
  past: string | null;
  disabled: boolean;
  onAdd: (card: ChosenCard) => void;
  onRemove: (cardId: string) => void;
}) {
  const t = useTranslations('releases.form.work');
  const tf = useTranslations('releases.form');
  const id = useId();
  const [query, setQuery] = useState('');
  const { state, found, retry } = useCardSearch(projectId, query);
  const held = new Set(chosen.map((card) => card.id));

  const empty: ReactNode =
    state === 'start' ? (
      t('start')
    ) : state === 'failed' ? (
      <span role="alert" className="flex flex-wrap items-center gap-2 text-(--el-text)">
        {t('searchFailed')}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          leftIcon={<RefreshCw className="size-[13px]" aria-hidden />}
          onClick={retry}
        >
          {tf('retry')}
        </Button>
      </span>
    ) : (
      t('noMatch', { query: query.trim() })
    );

  return (
    <div
      role="group"
      aria-labelledby={`${id}-label`}
      aria-describedby={`${id}-note`}
      className="flex flex-col gap-2"
    >
      <div className="flex items-baseline gap-2">
        <span id={`${id}-label`} className="font-sans text-sm font-medium text-(--el-text)">
          {t('label')}
        </span>
        <span className="font-sans text-xs text-(--el-text-secondary)">{t('optional')}</span>
      </div>
      <p id={`${id}-note`} className="m-0 font-sans text-xs text-(--el-text-secondary)">
        {t('note')}
      </p>
      {past ? <Refusal>{chosen.length > 0 ? `${past} ${t('pastFix')}` : past}</Refusal> : null}
      <Combobox
        label={t('search')}
        placeholder={t('search')}
        searchPlaceholder={t('search')}
        searchable
        value={null}
        disabled={disabled || past !== null}
        query={query}
        onQueryChange={setQuery}
        loading={state === 'searching'}
        loadingText={t('searching')}
        emptyText={empty}
        onChange={(cardId) => {
          const card = found.find((one) => one.id === cardId);
          if (card) onAdd(card);
        }}
        options={found.map((card) => {
          const done = card.status?.category === 'done';
          return {
            value: card.id,
            label: `${card.identifier} ${card.title}`,
            icon: <IssueTypeIcon type={card.kind as IssueType} className="size-4" />,
            disabled: done || held.has(card.id),
            ...(done ? { description: t('done') } : {}),
            ...(held.has(card.id) ? { trailing: <Pill tone="neutral">{t('chosen')}</Pill> } : {}),
          };
        })}
      />
      <p
        aria-live="polite"
        className={cn(
          'm-0 font-sans text-xs font-medium text-(--el-text-secondary)',
          chosen.length > 0 ? 'mt-1' : 'sr-only',
        )}
      >
        {chosen.length > 0 ? t('chosenCount', { count: chosen.length }) : ''}
      </p>
      {chosen.length > 0 ? (
        <ul className="m-0 list-none divide-y divide-(--el-border-soft) rounded-(--radius-card) border border-(--el-border) p-0">
          {chosen.map((card) => {
            const why = refused.get(card.id);
            return (
              <li
                key={card.id}
                className={cn(
                  'px-(--spacing-control-x) py-(--spacing-control-y)',
                  why && 'bg-(--el-tint-peach)',
                )}
              >
                <div className="flex items-center gap-2 text-sm">
                  <IssueTypeIcon type={card.kind as IssueType} className="size-4 shrink-0" />
                  <span
                    className={cn(
                      'shrink-0 font-mono text-xs',
                      why ? 'text-(--el-text-strong)' : 'text-(--el-text-secondary)',
                    )}
                  >
                    {card.identifier}
                  </span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate',
                      why ? 'text-(--el-text-strong)' : 'text-(--el-text)',
                    )}
                  >
                    {card.title}
                  </span>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={t('remove', { key: card.identifier })}
                    onClick={() => onRemove(card.id)}
                    className="shrink-0 rounded-(--radius-control) p-(--spacing-icon-btn) text-(--el-text-secondary) hover:text-(--el-text) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none disabled:opacity-50"
                  >
                    <X className="size-4" aria-hidden />
                  </button>
                </div>
                {why ? (
                  <p
                    role="alert"
                    className="m-0 mt-1 text-xs leading-relaxed text-(--el-text-strong)"
                  >
                    {why}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
