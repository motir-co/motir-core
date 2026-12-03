'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Cpu, Info } from 'lucide-react';
import { SettingsCard } from '@/components/settings/SettingsCard';
import {
  ModelCallout,
  ProjectModelLockedPanel,
  ProjectModelRow,
  ProjectModelUnavailable,
} from '@/components/settings/ProjectModelRows';
import type {
  ProjectHostedAgentSettingsDto,
  ProjectModelListDto,
} from '@/lib/dto/projectHostedAgentSettings';

// The AI planning room's PLANNING MODEL card (MOTIR-12498, design MOTIR-12497 ·
// `design/ai-settings/ai-planning-settings--planning-model.mock.html`): one row,
// the model that plans this project, as the project's override of its
// organisation's choice. It has NO footer of its own: its staged change joins the
// page's one Save footer on Planning mistakes, so the editor owns the hook below and
// hands the card its state. A locked or unreadable card never blocks saving the rest
// of the page.

type Load =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'ok'; dto: ProjectHostedAgentSettingsDto };

export interface PlanningModelState {
  load: Load;
  /** Undefined = untouched; null = staged back to inherit. */
  staged: string | null | undefined;
  /** The planning list while it is ready, else null. */
  ready: Extract<ProjectModelListDto, { state: 'ready' }> | null;
  /** The staged value differs from the stored one. */
  dirty: boolean;
  stage: (model: string | null) => void;
  cancel: () => void;
  retry: () => void;
  /** PATCH the staged value; resolves true on success (or nothing to save). */
  save: () => Promise<boolean>;
}

export function usePlanningModel(projectKey: string): PlanningModelState {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [staged, setStaged] = useState<string | null | undefined>(undefined);
  const readSeq = useRef(0);
  const url = `/api/projects/${encodeURIComponent(projectKey)}/hosted-agent-settings`;

  const read = useCallback(() => {
    const seq = ++readSeq.current;
    void fetch(url, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        if (seq !== readSeq.current) return;
        if (!res.ok) {
          setLoad({ state: 'failed' });
          return;
        }
        const dto = (await res.json()) as ProjectHostedAgentSettingsDto;
        if (seq !== readSeq.current) return;
        setStaged(undefined);
        setLoad({ state: 'ok', dto });
      })
      .catch(() => {
        if (seq === readSeq.current) setLoad({ state: 'failed' });
      });
  }, [url]);

  useEffect(() => {
    read();
  }, [read]);

  const retry = useCallback(() => {
    setLoad({ state: 'loading' });
    read();
  }, [read]);

  const ready =
    load.state === 'ok' && load.dto.planning.state === 'ready' ? load.dto.planning : null;
  const row = ready?.rows.find((r) => r.key === 'planning');
  const dirty = row !== undefined && staged !== undefined && staged !== row.model;

  const save = useCallback(async (): Promise<boolean> => {
    if (!dirty) return true;
    try {
      const res = await fetch(url, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ planning: staged }),
      });
      if (!res.ok) return false;
      const dto = (await res.json()) as ProjectHostedAgentSettingsDto;
      setStaged(undefined);
      setLoad({ state: 'ok', dto });
      return true;
    } catch {
      return false;
    }
  }, [dirty, url, staged]);

  return {
    load,
    staged,
    ready,
    dirty,
    stage: setStaged,
    cancel: () => setStaged(undefined),
    retry,
    save,
  };
}

export function PlanningModelCard({
  state,
  isAdmin,
  saving,
}: {
  state: PlanningModelState;
  isAdmin: boolean;
  saving: boolean;
}) {
  const t = useTranslations('settings.aiPlanning.models');
  const tOrg = useTranslations('settings.organization.aiModels');
  const tp = useTranslations('runs.hosted.picker');
  const { load, ready } = state;
  const dto = load.state === 'ok' ? load.dto : null;
  const orgName = dto?.organization.name ?? '';
  const planning = dto?.planning;
  const editable = ready !== null && isAdmin && ready.canEdit && ready.offered.length > 0;

  return (
    <SettingsCard
      testId="ai-planning-model"
      icon={<Cpu className="size-[17px]" aria-hidden />}
      title={t('card.title')}
      subtitle={dto ? t('card.subtitle', { org: orgName }) : undefined}
    >
      {load.state === 'failed' || planning?.state === 'unreadable' ? (
        <ProjectModelUnavailable
          body={t('unavailableBody')}
          retryLabel={tp('retry')}
          onRetry={state.retry}
          testId="ai-planning-model-unavailable"
        />
      ) : null}
      {planning?.state === 'locked' && dto ? (
        <ProjectModelLockedPanel
          ns="settings.aiPlanning.models"
          testId="ai-planning-model-locked"
          orgName={orgName}
          planName={dto.organization.planName}
          keptChoices={planning.keptChoices}
        />
      ) : null}
      {load.state === 'loading' || ready ? (
        <div className="@container" aria-busy={load.state === 'loading'}>
          <ul className="m-0 flex list-none flex-col p-0">
            <ProjectModelRow
              ns="settings.aiPlanning.models"
              testIdPrefix="ai-planning-model"
              name={tOrg('fn.planning.name')}
              desc={tOrg('fn.planning.desc')}
              row={ready?.rows.find((r) => r.key === 'planning')}
              offered={ready?.offered ?? []}
              staged={state.staged}
              orgName={orgName}
              editable={editable}
              saving={saving}
              onChange={state.stage}
              emptyPlaceholder={tp('emptyTrigger')}
            />
          </ul>
        </div>
      ) : null}
      {ready ? (
        <ModelCallout
          tint="plain"
          icon={<Info className="size-[15px]" aria-hidden />}
          testId="ai-planning-model-precedence"
        >
          {t.rich('precedence', {
            org: orgName,
            b: (chunks) => <b className="font-semibold text-(--el-text)">{chunks}</b>,
          })}
        </ModelCallout>
      ) : null}
    </SettingsCard>
  );
}
