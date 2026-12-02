'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Lock, RefreshCw, RotateCcw, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Combobox, type ComboboxOption } from '@/components/ui/Combobox';
import { Pill } from '@/components/ui/Pill';
import type {
  HostedAgentOfferedModelDto,
  ProjectModelKeyDto,
  ProjectModelRowDto,
  ProjectModelSourceDto,
} from '@/lib/dto/projectHostedAgentSettings';

// The project model-override rows (MOTIR-12498), shared by the two rooms design
// MOTIR-12497 puts them on: the Motir agent room (`settings.hostedAgent.*`) and the
// AI planning room's Planning model card (`settings.aiPlanning.models.*`). Both
// namespaces carry the same row vocabulary, so the rooms differ only in copy.
//
// Markup follows `OrgAiModelsRoom`'s row, group head, locked panel and callout
// (design § The rows / § The faces). The select always shows the model a job of
// that function uses; picking the inherited model is a reset, so a project choice
// never names the model it overrides.

export type ProjectModelsNamespace = 'settings.hostedAgent' | 'settings.aiPlanning.models';

/** A working value: undefined = untouched, null = staged back to inherit. */
export type StagedModels = Partial<Record<ProjectModelKeyDto, string | null>>;

/** What a row shows for its working value. Exported for the tests. */
export function projectModelRowView(row: ProjectModelRowDto, staged: string | null | undefined) {
  const isStaged = staged !== undefined && staged !== row.model;
  const value = isStaged ? staged : row.model;
  const shown = isStaged ? (value ?? row.inheritedModel) : row.effectiveModel;
  const source: ProjectModelSourceDto | null = isStaged
    ? value !== null
      ? 'project'
      : row.inheritedSource
    : row.effectiveSource;
  return { isStaged, value, shown, source };
}

/** The changed keys of a staged set against the read: what a save sends. */
export function changedModels(
  rows: readonly ProjectModelRowDto[],
  staged: StagedModels,
): StagedModels {
  const out: StagedModels = {};
  for (const row of rows) {
    const value = staged[row.key];
    if (value !== undefined && value !== row.model) out[row.key] = value;
  }
  return out;
}

export function ProjectModelRow({
  ns,
  testIdPrefix,
  name,
  desc,
  indent = false,
  row,
  offered,
  staged,
  orgName,
  editable,
  saving,
  onChange,
  emptyPlaceholder,
}: {
  ns: ProjectModelsNamespace;
  testIdPrefix: string;
  name: string;
  desc: string | null;
  indent?: boolean;
  /** Undefined while the read is in flight: the loading face. */
  row: ProjectModelRowDto | undefined;
  offered: readonly HostedAgentOfferedModelDto[];
  staged: string | null | undefined;
  orgName: string;
  editable: boolean;
  saving: boolean;
  /** A staged value: a model id, or null for inherit. */
  onChange: (model: string | null) => void;
  /** The trigger's text when the list offers nothing (the picker's empty face). */
  emptyPlaceholder?: string;
}) {
  const t = useTranslations(ns);
  const tOrg = useTranslations('settings.organization.aiModels');
  const id = row?.key;
  const grid =
    'grid grid-cols-[minmax(0,1fr)] items-start gap-x-4 gap-y-2 border-b border-(--el-border-soft) py-3 @lg:grid-cols-[minmax(0,10rem)_minmax(0,15rem)_minmax(0,1fr)]';

  if (!row) {
    return (
      <li className={grid} data-testid={`${testIdPrefix}-loading`}>
        <RowName name={name} desc={desc} indent={indent} />
        <div className="min-w-0">
          <Combobox
            options={[]}
            value={null}
            onChange={() => undefined}
            label={t('modelFor', { function: name })}
            placeholder={tOrg('loadingTrigger')}
            searchable={false}
            disabled
          />
        </div>
        <div className="flex min-h-(--height-control) items-center">
          <span aria-hidden className="block h-5 w-28 rounded-(--radius-badge) bg-(--el-muted)" />
        </div>
      </li>
    );
  }

  const view = projectModelRowView(row, staged);
  const options: ComboboxOption<string>[] = offered.map((m) => ({
    value: m.id,
    label: m.id,
    secondary: m.provider || undefined,
    ...(m.id === row.inheritedModel
      ? {
          description:
            row.inheritedSource === 'org'
              ? t('optionInheritedOrg', { org: orgName })
              : t('optionInheritedPlatform'),
        }
      : {}),
  }));
  const placeholder =
    offered.length === 0
      ? emptyPlaceholder
      : view.shown === null && view.source === 'by_difficulty'
        ? t('byDifficulty')
        : undefined;
  const fallbackFromOrg = row.effectiveSource === 'org';
  const withdrawnKey = `withdrawn.${fallbackFromOrg ? 'org' : 'platform'}${editable ? '' : 'Read'}`;

  return (
    <li className={grid} data-testid={`${testIdPrefix}-row-${id}`}>
      <RowName name={name} desc={desc} indent={indent} />
      <div className="min-w-0">
        <Combobox
          options={options}
          value={view.shown}
          // Picking the inherited model IS a reset: nothing is stored.
          onChange={(model) => onChange(model === row.inheritedModel ? null : model)}
          label={t('modelFor', { function: name })}
          placeholder={placeholder}
          searchable={false}
          disabled={!editable || saving}
        />
      </div>
      <div className="flex min-h-(--height-control) flex-wrap items-center gap-2">
        <SourcePill ns={ns} source={view.source} testId={`${testIdPrefix}-source-${id}`} />
        {row.withdrawn && !view.isStaged ? (
          <Pill severity="warning" data-testid={`${testIdPrefix}-withdrawn-chip-${id}`}>
            {t('withdrawnChip')}
          </Pill>
        ) : null}
        {view.isStaged ? (
          <span
            className="text-xs text-(--el-text-secondary)"
            data-testid={`${testIdPrefix}-staged-${id}`}
          >
            {t('staged')}
          </span>
        ) : null}
        {editable && view.value !== null ? (
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<RotateCcw className="size-[14px] text-(--el-icon-muted)" aria-hidden />}
            onClick={() => onChange(null)}
            disabled={saving}
            aria-label={t('resetAria', { function: name })}
            data-testid={`${testIdPrefix}-reset-${id}`}
          >
            {t('reset')}
          </Button>
        ) : null}
      </div>
      {row.withdrawn && row.model && !view.isStaged ? (
        <p
          role="note"
          data-testid={`${testIdPrefix}-withdrawn-${id}`}
          className="col-span-full m-0 flex items-start gap-2 text-[12.5px] leading-normal text-(--el-text) @lg:col-start-2"
        >
          <TriangleAlert className="mt-0.5 size-[13px] shrink-0 text-(--el-warning)" aria-hidden />
          <span>
            {t.rich(withdrawnKey, {
              model: row.model,
              function: name,
              org: orgName,
              fallback: row.effectiveModel ?? '',
              id: (chunks) => <s className="font-mono text-(--el-text-secondary)">{chunks}</s>,
              mono: (chunks) => <span className="font-mono">{chunks}</span>,
            })}
          </span>
        </p>
      ) : null}
    </li>
  );
}

function SourcePill({
  ns,
  source,
  testId,
}: {
  ns: ProjectModelsNamespace;
  source: ProjectModelSourceDto | null;
  testId: string;
}) {
  const t = useTranslations(ns);
  if (source === null) return null;
  if (source === 'project') {
    return (
      <Pill
        className="border-transparent bg-(--el-tint-lavender) text-(--el-text-strong)"
        data-testid={testId}
      >
        {t('source.override')}
      </Pill>
    );
  }
  const label =
    source === 'org'
      ? t('source.org')
      : source === 'by_difficulty'
        ? t('source.byDifficulty')
        : t('source.default');
  return (
    <Pill tone="neutral" data-testid={testId}>
      {label}
    </Pill>
  );
}

export function RowName({
  name,
  desc,
  indent,
}: {
  name: string;
  desc: string | null;
  indent: boolean;
}) {
  return (
    <div
      className={`flex min-h-(--height-control) flex-col justify-center gap-0.5 ${indent ? 'pl-4' : ''}`}
    >
      <span className="text-sm font-medium text-(--el-text)">{name}</span>
      {desc ? <span className="text-xs text-(--el-text-secondary)">{desc}</span> : null}
    </div>
  );
}

export function ProjectModelGroupHead({ title, list }: { title: string; list: string }) {
  return (
    <div className="flex flex-col gap-0.5 border-b border-(--el-border) pt-1 pb-2">
      <span className="font-mono text-[11px] font-semibold tracking-[0.06em] text-(--el-text-eyebrow) uppercase">
        {title}
      </span>
      <span className="text-xs text-(--el-text-secondary)">{list}</span>
    </div>
  );
}

/** The locked face. Takes NO model data — it cannot print a model id. */
export function ProjectModelLockedPanel({
  ns,
  testId,
  orgName,
  planName,
  keptChoices,
}: {
  ns: ProjectModelsNamespace;
  testId: string;
  orgName: string;
  planName: string | null;
  keptChoices: boolean;
}) {
  const t = useTranslations(ns);
  return (
    <div
      data-testid={testId}
      className="flex flex-col items-start gap-3 rounded-(--radius-card) border border-(--el-border) bg-(--el-surface) px-(--spacing-card-padding-16) py-(--spacing-card-padding-16)"
    >
      <span
        aria-hidden
        className="flex h-(--height-control-32) w-8 items-center justify-center rounded-(--radius-control) bg-(--el-tint-lavender) text-(--el-text-strong)"
      >
        <Lock className="h-4 w-4" />
      </span>
      <div className="flex flex-col gap-1">
        <p className="text-sm font-semibold text-(--el-text)">{t('locked.title')}</p>
        <p className="max-w-[58ch] text-xs text-(--el-text-secondary)">
          {planName
            ? t('locked.body', { org: orgName, plan: planName })
            : t('locked.bodyNoPlan', { org: orgName })}
        </p>
        {keptChoices ? (
          <p
            data-testid={`${testId}-not-applying`}
            className="max-w-[58ch] text-xs text-(--el-text-strong)"
          >
            {t('locked.notApplying', { org: orgName })}
          </p>
        ) : null}
        <p className="max-w-[58ch] text-xs text-(--el-text-secondary)">
          {t('locked.whoChanges', { org: orgName })}
        </p>
      </div>
    </div>
  );
}

/** The unreadable face. Takes NO model data — it cannot print a model id. */
export function ProjectModelUnavailable({
  body,
  retryLabel,
  onRetry,
  testId,
}: {
  body: string;
  retryLabel: string;
  onRetry: () => void;
  testId: string;
}) {
  return (
    <ModelCallout
      tint="peach"
      role="status"
      icon={<TriangleAlert className="size-[15px]" aria-hidden />}
      testId={testId}
    >
      <span className="block">{body}</span>
      <Button
        variant="secondary"
        size="sm"
        className="mt-2"
        leftIcon={<RefreshCw className="size-[13px]" aria-hidden />}
        onClick={onRetry}
        data-testid={`${testId}-retry`}
      >
        {retryLabel}
      </Button>
    </ModelCallout>
  );
}

/** The rooms' callout, its two tints. */
export function ModelCallout({
  tint,
  icon,
  children,
  testId,
  role,
}: {
  tint: 'peach' | 'plain';
  icon: ReactNode;
  children: ReactNode;
  testId?: string;
  role?: 'status' | 'note';
}) {
  const surface =
    tint === 'peach'
      ? 'bg-(--el-tint-peach) border-(--el-border-soft) text-(--el-text-strong)'
      : 'bg-(--el-surface) border-(--el-border) text-(--el-text-secondary)';
  const iconTone = tint === 'peach' ? 'text-(--el-warning)' : 'text-(--el-icon-muted)';
  return (
    <div
      data-testid={testId}
      {...(role ? { role } : {})}
      className={`flex gap-2.5 rounded-(--radius-card) border px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-xs leading-relaxed ${surface}`}
    >
      <span className={`mt-px shrink-0 ${iconTone}`}>{icon}</span>
      <span>{children}</span>
    </div>
  );
}
