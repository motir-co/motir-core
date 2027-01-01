'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ArrowRight, LoaderCircle, Milestone, RefreshCw, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import { Segmented } from '@/components/ui/Segmented';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { PROJECT_PHASE_VALUES, type ProjectPhase } from '@/lib/dto/projects';
import { RELEASE_TRAINS_SETTINGS_HREF } from '@/lib/settings/releaseTrainsHref';
import { setProjectPhaseAction } from '@/app/(authed)/settings/project/actions';

// The Phase room's card (Story MOTIR-7137 · MOTIR-13810), per
// `design/settings/project-phase.mock.html` (`design/settings/design-notes.md` § Phase
// room). Pressing an option saves it at once. The answer IS the confirmation: the card
// shows the phase it carries, and then the route is refreshed, because the settings rail
// and the command palette offer the Releases room on a live project only.
//
// `PHASE_LOCKED` is the one refusal with its own words and no retry, since the same
// attempt is refused again. Every other failure says nothing was changed and offers one.

type Outcome = { kind: 'refused' } | { kind: 'failed'; to: ProjectPhase } | null;

export function ProjectPhaseCard({
  phase,
  canChange,
}: {
  phase: ProjectPhase;
  canChange: boolean;
}) {
  const t = useTranslations('settings.phase');
  const router = useRouter();
  const [held, setHeld] = useState(phase);
  const [pendingTo, setPendingTo] = useState<ProjectPhase | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const saving = pendingTo !== null;
  const value = pendingTo ?? held;

  const change = async (to: ProjectPhase) => {
    if (saving) return;
    setOutcome(null);
    setPendingTo(to);
    const result = await setProjectPhaseAction(to).catch(() => null);
    if (result?.ok) {
      setHeld(result.phase);
      router.refresh();
    } else
      setOutcome(result?.code === 'PHASE_LOCKED' ? { kind: 'refused' } : { kind: 'failed', to });
    setPendingTo(null);
  };

  return (
    <SettingsCard
      testId="project-phase-card"
      icon={<Milestone className="size-[17px]" aria-hidden />}
      title={t('card.title')}
      subtitle={t('card.subtitle')}
      action={canChange ? null : <Pill tone="neutral">{t('readOnly')}</Pill>}
    >
      {canChange ? (
        <>
          <div className="flex flex-col items-start gap-2.5">
            <div className="flex flex-wrap items-center gap-3">
              <Segmented
                label={t('control.label')}
                value={value}
                onChange={(to) => void change(to)}
                disabled={saving}
                options={PROJECT_PHASE_VALUES.map((option) => ({
                  value: option,
                  label: t(`value.${option}`),
                  icon:
                    option === pendingTo ? (
                      <LoaderCircle className="size-[14px] animate-spin" />
                    ) : undefined,
                }))}
              />
              {saving ? (
                <span role="status" className="text-(--el-text-secondary) text-xs">
                  {t('saving')}
                </span>
              ) : null}
            </div>
            <p className="text-(--el-text-secondary) m-0 max-w-[62ch] text-xs leading-relaxed">
              {t(`hint.${value}`)}
            </p>
          </div>

          {outcome?.kind === 'failed' ? (
            <div
              role="alert"
              className="text-(--el-text) flex flex-wrap items-center gap-2.5 text-xs"
            >
              <TriangleAlert
                className="size-[14px] shrink-0 text-(--el-danger-on-surface)"
                aria-hidden
              />
              <span>{t('changeFailed')}</span>
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<RefreshCw className="size-[13px]" aria-hidden />}
                onClick={() => void change(outcome.to)}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}

          {outcome?.kind === 'refused' ? (
            <div
              role="alert"
              className="flex gap-2.5 rounded-(--radius-card) border border-(--el-border-soft) bg-(--el-tint-peach) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-xs leading-relaxed text-(--el-text-strong)"
            >
              <TriangleAlert
                className="mt-px size-[15px] shrink-0 text-(--el-text-strong)"
                aria-hidden
              />
              <div className="min-w-0">
                <p className="m-0 font-semibold">{t('refused.title')}</p>
                <p className="m-0 mt-0.5">{t('refused.reason')}</p>
                <Link
                  href={RELEASE_TRAINS_SETTINGS_HREF}
                  className="mt-1.5 inline-flex items-center gap-1 font-medium text-(--el-text-strong) underline"
                >
                  {t('refused.link')}
                  <ArrowRight className="size-[13px]" aria-hidden />
                </Link>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <span className="text-sm font-medium text-(--el-text)">{t('control.label')}</span>
            <Pill
              className={`border-transparent text-(--el-text-strong) ${held === 'live' ? 'bg-(--el-tint-mint)' : 'bg-(--el-tint-sky)'}`}
            >
              {t(`value.${held}`)}
            </Pill>
          </div>
          <p className="text-(--el-text-secondary) m-0 text-xs leading-relaxed">
            {t(`readOnlyValue.${held}`)}
          </p>
          <p className="text-(--el-text-secondary) m-0 text-xs leading-relaxed">
            {t('readOnlyNote')}
          </p>
        </>
      )}
    </SettingsCard>
  );
}
