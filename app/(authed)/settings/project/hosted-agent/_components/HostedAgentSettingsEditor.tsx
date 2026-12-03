'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Cloud, Info, Lock } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { useToast } from '@/components/ui/Toast';
import { SettingsCard } from '@/components/settings/SettingsCard';
import {
  changedModels,
  ModelCallout,
  ProjectModelGroupHead,
  ProjectModelLockedPanel,
  ProjectModelRow,
  ProjectModelUnavailable,
  type StagedModels,
} from '@/components/settings/ProjectModelRows';
import type {
  ProjectHostedAgentSettingsDto,
  ProjectModelKeyDto,
  ProjectModelListDto,
  ProjectModelRowDto,
} from '@/lib/dto/projectHostedAgentSettings';

// HostedAgentSettingsEditor (Story MOTIR-6989 · MOTIR-6995, widened by MOTIR-12498)
// — the Motir agent room's model card, per `design/settings/hosted-agent.mock.html`
// and its delta `hosted-agent--model-overrides.mock.html` (design MOTIR-12497,
// `design/settings/design-notes.md` § Project model overrides).
//
// A client ISLAND over `GET / PATCH /api/projects/[key]/hosted-agent-settings`. It
// reads on mount rather than being seeded by the server, because the card's
// loading, locked and unreadable faces ARE the read: the offers, the tier and the
// effective models are read fresh on every call, and *Try again* re-asks without
// re-running the page.
//
// Nine rows in two groups: Motir AI (Guide · Debug · Ask, the planning-model list)
// and Run-side (Review agent, the four difficulty levels, Design run, the run-model
// list). Planning is on the AI planning room. ONE face for the card: unreadable
// beats locked beats ready, so a split between the two lists shows locked.
//
// The Save is explicit: changes are staged, *Save changes* PATCHes only the keys
// that differ, and the response IS the confirmation — it replaces the read in
// place, never a `router.refresh()` (CLAUDE.md § page state, case 1).

const ASSIST_KEYS = ['guide', 'debug', 'ask'] as const;
const LEVEL_KEYS = ['trivial', 'low', 'medium', 'high'] as const;

type Load =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'ok'; dto: ProjectHostedAgentSettingsDto };

type Face =
  | { face: 'loading' }
  | { face: 'unavailable' }
  | { face: 'locked'; keptChoices: boolean }
  | {
      face: 'ready';
      assist: Extract<ProjectModelListDto, { state: 'ready' }>;
      runs: Extract<ProjectModelListDto, { state: 'ready' }>;
    };

/** The card's one face from its two lists. Exported for the test. */
export function faceOf(load: Load): Face {
  if (load.state === 'loading') return { face: 'loading' };
  if (load.state === 'failed') return { face: 'unavailable' };
  const { assist, runs } = load.dto;
  if (assist.state === 'unreadable' || runs.state === 'unreadable') return { face: 'unavailable' };
  if (assist.state === 'locked' || runs.state === 'locked') {
    return {
      face: 'locked',
      keptChoices:
        (assist.state === 'locked' && assist.keptChoices) ||
        (runs.state === 'locked' && runs.keptChoices),
    };
  }
  return { face: 'ready', assist, runs };
}

export function HostedAgentSettingsEditor({
  projectKey,
  canConfigure,
}: {
  projectKey: string;
  /** Whether the actor holds the room's WRITE key (`ai:configure`), read off the
   *  registry entry by the page. Without it the card is read-only. */
  canConfigure: boolean;
}) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const tl = useTranslations('labels');
  const tp = useTranslations('runs.hosted.picker');
  const tOrg = useTranslations('settings.organization.aiModels');
  const { toast } = useToast();

  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [staged, setStaged] = useState<StagedModels>({});
  const [saving, setSaving] = useState(false);
  // A read resolving after a newer one (Try again pressed twice) never lands.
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
        setStaged({});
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

  const face = faceOf(load);
  const dto = load.state === 'ok' ? load.dto : null;
  const orgName = dto?.organization.name ?? '';
  const ready = face.face === 'ready' ? face : null;
  const rows: ProjectModelRowDto[] = ready ? [...ready.assist.rows, ...ready.runs.rows] : [];
  const runsEmpty = ready !== null && ready.runs.offered.length === 0;
  const editable = ready !== null && canConfigure && ready.runs.canEdit;
  const changes = changedModels(rows, staged);
  const dirty = Object.keys(changes).length > 0;

  const choose = useCallback((key: ProjectModelKeyDto, model: string | null) => {
    setStaged((prev) => ({ ...prev, [key]: model }));
  }, []);

  const cancel = useCallback(() => setStaged({}), []);

  // A plain function: the React Compiler memoizes it (a manual useCallback over the
  // derived `changes` could not be preserved).
  const save = () => {
    if (!editable || !dirty || saving) return;
    setSaving(true);
    const failed = () => {
      setSaving(false);
      toast({
        variant: 'error',
        title: t('hostedAgent.errorTitle'),
        description: t('hostedAgent.saveError'),
      });
    };
    void fetch(url, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(changes),
    })
      .then(async (res) => {
        if (!res.ok) {
          failed();
          return;
        }
        // The response IS the confirmation and the authoritative read.
        const saved = (await res.json()) as ProjectHostedAgentSettingsDto;
        setStaged({});
        setLoad({ state: 'ok', dto: saved });
        setSaving(false);
        toast({
          variant: 'success',
          title: t('hostedAgent.savedTitle'),
          description: t('hostedAgent.savedDesc'),
        });
      })
      .catch(failed);
  };

  const rowFor = (
    key: ProjectModelKeyDto,
    list: Extract<ProjectModelListDto, { state: 'ready' }> | null,
    name: string,
    desc: string | null,
    indent = false,
  ) => (
    <ProjectModelRow
      key={key}
      ns="settings.hostedAgent"
      testIdPrefix="hosted-agent"
      name={name}
      desc={desc}
      indent={indent}
      row={list?.rows.find((r) => r.key === key)}
      offered={list?.offered ?? []}
      staged={staged[key]}
      orgName={orgName}
      editable={editable && (list?.offered.length ?? 0) > 0}
      saving={saving}
      onChange={(model) => choose(key, model)}
      emptyPlaceholder={tp('emptyTrigger')}
    />
  );

  const fnName = (key: string) => tOrg(`fn.${key}.name` as never);
  const fnDesc = (key: string) => tOrg(`fn.${key}.desc` as never);
  const showRows = face.face === 'loading' || face.face === 'ready';

  return (
    <SettingsCard
      testId="hosted-agent-settings"
      icon={<Cloud className="size-[17px]" aria-hidden />}
      title={t('hostedAgent.card.title')}
      subtitle={dto ? t('hostedAgent.card.subtitle', { org: orgName }) : undefined}
      footer={
        editable ? (
          <div className="flex items-center justify-end gap-2.5 border-t border-(--el-border-soft) bg-(--el-surface-soft) px-(--spacing-card-padding) py-3.5">
            <span
              className="mr-auto text-xs text-(--el-text-secondary)"
              data-testid="hosted-agent-footer-hint"
            >
              {dirty ? t('aiPlanning.footer.dirtyHint') : null}
            </span>
            <Button variant="secondary" onClick={cancel} disabled={!dirty || saving}>
              {tc('cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={save}
              loading={saving}
              disabled={!dirty || saving}
              data-testid="hosted-agent-save"
            >
              {t('aiPlanning.footer.save')}
            </Button>
          </div>
        ) : null
      }
    >
      {!canConfigure && face.face !== 'locked' ? (
        <ModelCallout
          tint="plain"
          icon={<Lock className="size-[15px]" aria-hidden />}
          testId="hosted-agent-readonly-banner"
        >
          {t('hostedAgent.readOnlyBanner')}
        </ModelCallout>
      ) : null}

      {face.face === 'unavailable' ? (
        <ProjectModelUnavailable
          body={t('hostedAgent.unavailableBody')}
          retryLabel={tp('retry')}
          onRetry={retry}
          testId="hosted-agent-unavailable"
        />
      ) : null}

      {face.face === 'locked' && dto ? (
        <ProjectModelLockedPanel
          ns="settings.hostedAgent"
          testId="hosted-agent-locked"
          orgName={orgName}
          planName={dto.organization.planName}
          keptChoices={face.keptChoices}
        />
      ) : null}

      {runsEmpty ? (
        <ModelCallout
          tint="plain"
          role="status"
          icon={<Info className="size-[15px]" aria-hidden />}
          testId="hosted-agent-empty"
        >
          {t('hostedAgent.emptyBody')}
        </ModelCallout>
      ) : null}

      {showRows ? (
        <div className="@container flex flex-col gap-4" aria-busy={face.face === 'loading'}>
          <div
            className="hidden grid-cols-[minmax(0,10rem)_minmax(0,15rem)_minmax(0,1fr)] gap-x-4 font-mono text-[11px] font-semibold tracking-[0.06em] text-(--el-text-eyebrow) uppercase @lg:grid"
            aria-hidden
          >
            <span>{t('hostedAgent.col.function')}</span>
            <span>{t('hostedAgent.col.model')}</span>
            <span>{t('hostedAgent.col.source')}</span>
          </div>
          <div className="flex flex-col">
            <ProjectModelGroupHead
              title={t('hostedAgent.group.assist.title')}
              list={t('hostedAgent.group.assist.list')}
            />
            <ul className="m-0 flex list-none flex-col p-0">
              {ASSIST_KEYS.map((key) =>
                rowFor(key, ready?.assist ?? null, fnName(key), fnDesc(key)),
              )}
            </ul>
          </div>
          <div className="flex flex-col">
            <ProjectModelGroupHead
              title={tOrg('group.runs.title')}
              list={tOrg('group.runs.list')}
            />
            <ul className="m-0 flex list-none flex-col p-0">
              {rowFor('review', ready?.runs ?? null, fnName('review'), fnDesc('review'))}
              <li
                data-testid="hosted-agent-agent-run"
                className="flex flex-col gap-0.5 border-b border-(--el-border-soft) pt-3 pb-1"
              >
                <span className="text-sm font-medium text-(--el-text)">
                  {tOrg('agentRun.name')}
                </span>
                <span className="text-xs text-(--el-text-secondary)">{tOrg('agentRun.desc')}</span>
              </li>
              {LEVEL_KEYS.map((key) =>
                rowFor(key, ready?.runs ?? null, tl(`difficulty.${key}`), null, true),
              )}
              {rowFor('design', ready?.runs ?? null, fnName('design'), fnDesc('design'))}
            </ul>
          </div>
        </div>
      ) : null}

      {ready && !runsEmpty && dto?.noDifficulty?.effective ? (
        <ModelCallout
          tint="plain"
          icon={<Info className="size-[15px]" aria-hidden />}
          testId="hosted-agent-no-difficulty"
        >
          {t.rich('hostedAgent.noDifficulty', {
            model: dto.noDifficulty.effective,
            id: (chunks) => <MonoId>{chunks}</MonoId>,
            b: (chunks) => <strong className="font-semibold">{chunks}</strong>,
          })}
        </ModelCallout>
      ) : null}

      {ready ? (
        <ModelCallout
          tint="plain"
          icon={<Info className="size-[15px]" aria-hidden />}
          testId="hosted-agent-precedence"
        >
          {t.rich('hostedAgent.precedence', {
            org: orgName,
            b: (chunks) => <b className="font-semibold text-(--el-text)">{chunks}</b>,
          })}
        </ModelCallout>
      ) : null}
    </SettingsCard>
  );
}

function MonoId({ children }: { children: ReactNode }) {
  return <span className="font-mono text-(--el-text-identifier)">{children}</span>;
}
