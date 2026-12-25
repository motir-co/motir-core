'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowRight, Loader2, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { CreateProjectNotAllowed } from '@/components/projects/CreateProjectNotAllowed';
import { cn } from '@/lib/utils/cn';

// The shared choice treatment (Story MOTIR-8360 / MOTIR-13105, designed by MOTIR-9818 in
// `design/onboarding-entrance/design-notes.md` § "Choice after an idea"). It renders the two
// choices — Build it directly, Make a plan — in one of three layouts and owns the pick's
// pending / Record-error / Retry state, so the onboarding entrance and the create-project
// question share ONE treatment. It is action-agnostic: the caller hands in `onPick`, which
// submits the person's pick and resolves to a failure result (success is the caller's own
// redirect, so nothing navigates here). It carries no server-only import.
//
// The recommendation is carried by treatment alone: the recommended choice is the primary
// Button, the other is a one-line link-role control under it; with no recommendation both are
// the same primary Button (Equal-choice layout). No tag, badge, icon or text marks a lead.

export type ChoiceKind = 'build_directly' | 'plan';

/** What a pick resolves to when the caller does not redirect. */
export type PickFailure = { ok: false; code: string };

/** The build path's refusal, rendered beside Build it directly. */
export interface ChoiceRefusal {
  code: string;
  message: string;
}

export interface OnboardingChoiceTreatmentProps {
  recommendation: ChoiceKind | null;
  /** False withholds Build it directly, for a person who may not create a project, and says
   *  who can under the choice that is left. */
  canBuild: boolean;
  blocked?: ChoiceRefusal | null;
  /** Submit the pick. Resolves (or throws) only when the pick did not succeed. */
  onPick: (choice: ChoiceKind) => Promise<PickFailure | void>;
  /** `lg` on the entrance, `md` inside the dialog. */
  size?: 'md' | 'lg';
  /** Disables both controls (e.g. no idea typed yet in the dialog). */
  disabled?: boolean;
}

/**
 * Which of the notice's words a refusal takes: the live-app cap and the used-up budget name
 * themselves; every other refusal reads as no credit.
 */
function blockedCopy(code: string): 'liveAppCap' | 'exhausted' | 'noCredit' {
  if (code === 'live_app_cap') return 'liveAppCap';
  return /exhaust/i.test(code) ? 'exhausted' : 'noCredit';
}

const LINK_CLASS =
  'inline-flex w-fit items-center justify-center gap-2 rounded-(--radius-control) text-[15px] font-semibold text-(--el-text) underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) disabled:cursor-not-allowed disabled:no-underline disabled:opacity-60';

export function OnboardingChoiceTreatment({
  recommendation,
  canBuild,
  blocked = null,
  onPick,
  size = 'lg',
  disabled = false,
}: OnboardingChoiceTreatmentProps) {
  const t = useTranslations('onboarding.choice');
  const shell = useTranslations('shell.project');
  const [pending, setPending] = useState<ChoiceKind | null>(null);
  const [failedPick, setFailedPick] = useState<ChoiceKind | null>(null);
  const retryRef = useRef<HTMLButtonElement>(null);

  // Focus moves to Retry the moment the Record error appears.
  useEffect(() => {
    if (failedPick) retryRef.current?.focus();
  }, [failedPick]);

  async function pick(choice: ChoiceKind) {
    if (pending) return;
    setFailedPick(null);
    setPending(choice);
    let failed = false;
    try {
      const result = await onPick(choice);
      failed = !!result && result.ok === false;
    } catch {
      // A rejected action call is the same Record error as a typed failure.
      failed = true;
    }
    // A success redirects away; only a failure lands back here.
    setPending(null);
    if (failed) setFailedPick(choice);
  }

  const busy = pending !== null;
  const buildBlocked = blocked !== null;
  const noticeId = 'onboarding-choice-blocked';
  const labels: Record<ChoiceKind, string> = { build_directly: t('build'), plan: t('plan') };

  function primary(choice: ChoiceKind) {
    const refused = choice === 'build_directly' && buildBlocked;
    return (
      <Button
        type="button"
        variant="primary"
        size={size}
        className="w-full"
        loading={pending === choice}
        disabled={disabled || refused || (busy && pending !== choice)}
        aria-describedby={refused ? noticeId : undefined}
        rightIcon={<ArrowRight className="size-4" aria-hidden />}
        onClick={() => void pick(choice)}
      >
        {labels[choice]}
      </Button>
    );
  }

  function link(choice: ChoiceKind) {
    const refused = choice === 'build_directly' && buildBlocked;
    const inert = disabled || refused || (busy && pending !== choice);
    return (
      // A button exposed with the link role: the Secondary choice line.
      <button
        type="button"
        role="link"
        className={cn(LINK_CLASS, 'mx-auto')}
        disabled={inert}
        aria-describedby={refused ? noticeId : undefined}
        aria-busy={pending === choice || undefined}
        onClick={() => void pick(choice)}
      >
        {pending === choice && <Loader2 className="size-4 animate-spin" aria-hidden />}
        <span>{labels[choice]}</span>
      </button>
    );
  }

  const notice = blocked ? (
    <div
      id={noticeId}
      role="status"
      className="flex items-start gap-2 rounded-(--radius-card) bg-(--el-tint-yellow) p-(--spacing-card-padding-12) text-left text-(--el-text-strong)"
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="grid gap-1 text-[14px]">
        <p className="font-semibold">{t(`blocked.${blockedCopy(blocked.code)}.heading`)}</p>
        <p>{t(`blocked.${blockedCopy(blocked.code)}.body`)}</p>
        <p>{blocked.message}</p>
      </div>
    </div>
  ) : null;

  return (
    <div className="grid gap-3">
      {!canBuild ? (
        <div className="grid gap-3" data-layout="plan-only">
          {primary('plan')}
          <CreateProjectNotAllowed message={shell('whoCanCreate')} />
        </div>
      ) : recommendation === null ? (
        <div className="grid gap-3 md:grid-cols-2" data-layout="equal">
          <div className="grid content-start gap-2">
            {primary('build_directly')}
            {notice}
          </div>
          <div className="grid content-start gap-2">{primary('plan')}</div>
        </div>
      ) : (
        <div className="grid gap-2" data-layout={`lead-${recommendation}`}>
          {recommendation === 'build_directly' ? (
            <>
              <div className="grid gap-2">
                {primary('build_directly')}
                {notice}
              </div>
              {link('plan')}
            </>
          ) : (
            <>
              {primary('plan')}
              <div className="grid gap-2">
                {link('build_directly')}
                {notice}
              </div>
            </>
          )}
        </div>
      )}

      {pending && (
        <p role="status" className="text-[13px] text-(--el-text-secondary)">
          {t('pending.announce')}
        </p>
      )}

      {failedPick && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-(--radius-card) border border-(--el-danger) bg-(--el-danger-surface) p-(--spacing-card-padding-12) text-(--el-text-strong)"
        >
          <TriangleAlert className="size-4 shrink-0 text-(--el-danger-on-surface)" aria-hidden />
          <span className="mr-auto text-[14px]">{t('error.record')}</span>
          <Button
            ref={retryRef}
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void pick(failedPick)}
          >
            {t('error.retry')}
          </Button>
        </div>
      )}
    </div>
  );
}
