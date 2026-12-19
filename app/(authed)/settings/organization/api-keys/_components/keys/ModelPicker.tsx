'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, ChevronRight, TriangleAlert } from 'lucide-react';
import { Checkbox } from '@/components/ui/Checkbox';
import { cn } from '@/lib/utils/cn';
import type { MintModelOption } from './MintKeyForm';
import { groupModelsByProvider, selectedCount, UNKNOWN_PROVIDER_ID } from './modelGroups';

// THE ALLOWED-MODELS PICKER (MOTIR-13025 · design/api-keys
// `api-keys--allowed-models.mock.html`, notes § AMENDMENT — Allowed models grouped by
// provider). One row per provider: a collapse button, the provider's select box and a
// count. The collapse button and the select box are two separate buttons — collapsing
// never changes the selection, and selecting never opens or closes a provider. The
// selection itself belongs to the form (it is what the key is created with); only
// which providers are open lives here.

export function ModelPicker({
  models,
  selected,
  onChange,
  invalid,
}: {
  models: MintModelOption[];
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  /** Nothing is selected and the person tried to create the key. */
  invalid: boolean;
}) {
  const t = useTranslations('apiKeys.keys.mint');
  const baseId = useId();
  const groups = groupModelsByProvider(models);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());

  function toggleOpen(id: string) {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function setMany(ids: readonly string[], on: boolean) {
    const next = new Set(selected);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    onChange(next);
  }

  return (
    <ul
      data-testid="mint-model-groups"
      className={cn(
        'flex flex-col rounded-(--radius-card) border',
        invalid ? 'border-(--el-danger)' : 'border-(--el-border-soft)',
      )}
    >
      {groups.map((group, index) => {
        const name = group.id === UNKNOWN_PROVIDER_ID ? t('providerOther') : group.name;
        const count = group.models.length;
        const chosen = selectedCount(group, selected);
        const isOpen = open.has(group.id);
        const groupId = `${baseId}-g${index}`;
        const state = chosen === count ? 'all' : chosen === 0 ? 'none' : 'some';
        return (
          <li
            key={group.id}
            data-provider={group.id === UNKNOWN_PROVIDER_ID ? 'other' : group.id}
            className="border-b border-(--el-border-soft) last:border-0"
          >
            <div className="flex items-center gap-2 px-(--spacing-control-x-8) py-(--spacing-control-y-8)">
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={groupId}
                aria-label={t('groupLabel', { provider: name })}
                onClick={() => toggleOpen(group.id)}
                className="inline-flex shrink-0 items-center justify-center rounded-(--radius-control) p-(--spacing-icon-btn) text-(--el-text-secondary) hover:bg-(--el-muted) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isOpen ? (
                  <ChevronDown className="size-4" aria-hidden />
                ) : (
                  <ChevronRight className="size-4" aria-hidden />
                )}
              </button>
              <Checkbox
                label={name}
                labelVisible
                className="[&>span:last-child]:font-medium"
                checked={state === 'all'}
                indeterminate={state === 'some'}
                stateLabels={{
                  checked: t('providerAll', { count }),
                  unchecked: t('providerNone'),
                  mixed: t('providerSome', { selected: chosen, count }),
                }}
                onChange={(on) =>
                  setMany(
                    group.models.map((m) => m.id),
                    on,
                  )
                }
              />
              <span
                data-testid={`mint-provider-count-${group.id === UNKNOWN_PROVIDER_ID ? 'other' : group.id}`}
                className="ml-auto font-sans text-xs text-(--el-text-secondary)"
              >
                {state === 'all'
                  ? t('countAll', { count })
                  : state === 'none'
                    ? t('countNone')
                    : t('countSome', { selected: chosen, count })}
              </span>
            </div>
            <ul
              id={groupId}
              role="group"
              aria-label={t('groupLabel', { provider: name })}
              hidden={!isOpen}
              className="grid gap-2 px-(--spacing-control-x-12) py-(--spacing-control-y-8) md:grid-cols-2"
            >
              {group.models.map((m) => (
                <li
                  key={m.id}
                  className="flex items-start gap-2 rounded-(--radius-control) border border-(--el-border-soft) px-(--spacing-control-x-8) py-(--spacing-control-y-4)"
                >
                  <Checkbox
                    checked={selected.has(m.id)}
                    onChange={(on) => setMany([m.id], on)}
                    label={m.id}
                    stateLabels={{ checked: t('modelAllowed'), unchecked: t('modelNotAllowed') }}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="font-mono text-xs break-all text-(--el-text)">{m.id}</span>
                    <span className="font-sans text-xs text-(--el-text-secondary)">{m.price}</span>
                  </span>
                </li>
              ))}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}

/** The line under the list: what the selection makes of the key, or why none can be made. */
export function ModelSelectionSummary({
  selected,
  total,
  invalid,
  errorId,
}: {
  selected: number;
  total: number;
  invalid: boolean;
  errorId: string;
}) {
  const t = useTranslations('apiKeys.keys.mint');
  if (invalid) {
    return (
      <p
        id={errorId}
        role="alert"
        data-testid="mint-models-error"
        className="flex items-center gap-1.5 font-sans text-sm text-(--el-danger-on-surface)"
      >
        <TriangleAlert className="size-4 shrink-0" aria-hidden />
        {t('modelsNoneError')}
      </p>
    );
  }
  const bold = (chunks: React.ReactNode) => (
    <b className="font-semibold text-(--el-text)">{chunks}</b>
  );
  return (
    <p
      role="status"
      data-testid="mint-models-summary"
      className="font-sans text-xs text-(--el-text-secondary)"
    >
      {selected === total
        ? t.rich('summaryAll', { count: total, b: bold })
        : t.rich('summarySome', { selected, count: total, b: bold })}
    </p>
  );
}
