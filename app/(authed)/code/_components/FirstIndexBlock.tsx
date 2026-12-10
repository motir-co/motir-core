'use client';

import { useEffect, useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Check, Circle, CircleDot, RotateCw, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import type { CodeFirstIndexDTO, CodeFirstIndexStageDTO } from '@/lib/dto/codeContext';
import { resumeFirstIndexAction, type ResumeFirstIndexResult } from '../_actions';
import { formatCodeTime } from './formatCodeTime';

// A REPOSITORY'S FIRST INDEX, STAGE BY STAGE, AND RESUME (MOTIR-12758 · design
// MOTIR-12757, design/code-context §19, `code-context--first-index-stages.mock.html`).
//
// The row's last child while its first index runs or after it failed. It renders
// the DTO `lib/codeGraph/firstIndexState.ts` derived and decides nothing about the
// state: the chip beside it is still `indexState.ts`'s.

/** The stages in order, as the step list draws them. */
export const FIRST_INDEX_STAGES: readonly CodeFirstIndexStageDTO[] = [
  'fetch',
  'parse',
  'build',
  'load',
  'search',
];

/**
 * How often the rows re-read a running first index (§19, criterion 4). The next
 * stage is the service's to write, so the page asks again; fifteen seconds is
 * finer than any stage takes and coarse enough that a page left open costs little.
 */
export const FIRST_INDEX_REFRESH_MS = 15_000;

type StepKind = 'done' | 'current' | 'failed' | 'pending';

const monoCode = (chunks: ReactNode) => (
  <code className="font-mono text-xs text-(--el-text)">{chunks}</code>
);

/** Each step's kind: those before `at` are done, `at` is current or failed. */
function stepKind(index: number, at: number, failed: boolean): StepKind {
  if (index < at) return 'done';
  if (index > at) return 'pending';
  return failed ? 'failed' : 'current';
}

function StepGlyph({ kind }: { kind: StepKind }) {
  if (kind === 'done') {
    return <Check className="h-3.5 w-3.5 shrink-0 text-(--el-success)" aria-hidden />;
  }
  if (kind === 'failed') {
    return <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-(--el-warning)" aria-hidden />;
  }
  if (kind === 'current') {
    return <CircleDot className="h-3.5 w-3.5 shrink-0 text-(--el-info)" aria-hidden />;
  }
  return <Circle className="h-3.5 w-3.5 shrink-0 text-(--el-text-faint)" aria-hidden />;
}

/** §19.3's step list: the state never rests on the glyph or its colour alone. */
function StageList({ at, failed }: { at: CodeFirstIndexStageDTO; failed: boolean }) {
  const t = useTranslations('code.repositories.firstIndex');
  const index = FIRST_INDEX_STAGES.indexOf(at);
  return (
    <ol
      aria-label={t('stagesLabel')}
      className="flex flex-wrap items-center gap-x-4 gap-y-1 font-sans text-sm"
    >
      {FIRST_INDEX_STAGES.map((stage, i) => {
        const label = t(`stages.${stage}`);
        const kind = stepKind(i, index, failed);
        const here = kind === 'current' || kind === 'failed';
        return (
          <li key={stage} className="flex items-center gap-1.5">
            <StepGlyph kind={kind} />
            <span
              className={
                here ? 'font-medium text-(--el-text-strong)' : 'text-(--el-text-secondary)'
              }
            >
              <span className="sr-only">{t(`stageState.${kind}`, { stage: label })}</span>
              <span aria-hidden>{label}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Panels 1–4: the steps, then the count and the start. Promises no end (§19.4). */
function RunningBlock({ view }: { view: Extract<CodeFirstIndexDTO, { state: 'running' }> }) {
  const t = useTranslations('code.repositories.firstIndex');
  const locale = useLocale();
  const count =
    view.count === null
      ? null
      : view.stage === 'parse'
        ? t('progress.parse', { ...view.count })
        : view.stage === 'load'
          ? t('progress.load', { ...view.count })
          : null;
  return (
    <div className="flex basis-full flex-col gap-1.5">
      <StageList at={view.stage} failed={false} />
      <p className="font-sans text-sm text-(--el-text-secondary)">
        {count !== null ? <>{count} </> : null}
        {view.startedAt !== null
          ? t('started', { startedAt: formatCodeTime(view.startedAt, locale) })
          : t('queued')}
      </p>
    </div>
  );
}

/** The refusal's reason key under `resumeErrorReason`. */
type RefusalKey = 'unavailable' | 'alreadyRunning' | 'nothingToResume' | 'forbidden';

function refusalKey(result: Extract<ResumeFirstIndexResult, { ok: false }>): RefusalKey {
  if (result.reason === 'already_running') return 'alreadyRunning';
  if (result.reason === 'nothing_to_resume') return 'nothingToResume';
  return result.reason;
}

/** Panels 5–9: where it stopped, why, and — for a manager — Resume. */
function FailedBlock({
  repoRef,
  view,
  canResume,
}: {
  repoRef: string;
  view: Extract<CodeFirstIndexDTO, { state: 'failed' }>;
  canResume: boolean;
}) {
  const t = useTranslations('code.repositories.firstIndex');
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [refusal, setRefusal] = useState<RefusalKey | null>(null);
  const resumeLabel = t(`stages.${view.resumeFrom}`);

  function resume() {
    // §19.3: the refusal sentence goes when the button is pressed again.
    setRefusal(null);
    startTransition(async () => {
      const result = await resumeFirstIndexAction(repoRef);
      // A state update after an await leaves the transition unless wrapped again,
      // so the refusal would show while the button still read "Resuming…".
      if (!result.ok) startTransition(() => setRefusal(refusalKey(result)));
      // The row is server-rendered: a resume, and the two 409s, re-read it (§19.4),
      // so the fresh row — running, or no block at all — replaces this one.
      if (result.ok || result.reason !== 'unavailable') router.refresh();
    });
  }

  return (
    <div className="flex basis-full flex-col gap-2">
      <StageList at={view.failedStage} failed />
      <div className="flex items-start gap-1.5 font-sans text-sm">
        <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--el-warning)" aria-hidden />
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-(--el-warning-text)">
            {t('failed.title', { stage: t(`stages.${view.failedStage}`) })}
          </p>
          {view.failedAt !== null && view.reason !== null ? (
            <p className="text-(--el-text-secondary)">
              {t.rich('failed.reason', {
                failedAt: formatCodeTime(view.failedAt, locale),
                reason: view.reason,
                message: view.message ?? '',
                code: monoCode,
              })}
            </p>
          ) : null}
          <p className="text-(--el-text-secondary)">
            {view.restart ? t('failed.expired') : t('failed.resumeHint', { stage: resumeLabel })}
          </p>
          {!canResume ? <p className="text-(--el-text-secondary)">{t('failed.readOnly')}</p> : null}
        </div>
      </div>
      {canResume ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            size="sm"
            loading={pending}
            leftIcon={pending ? undefined : <RotateCw className="h-3.5 w-3.5" aria-hidden />}
            onClick={resume}
          >
            {pending
              ? t('resuming')
              : view.restart
                ? t('restart')
                : t('resume', { stage: resumeLabel })}
          </Button>
          {refusal !== null ? (
            <p role="alert" className="font-sans text-sm text-(--el-warning-text)">
              {t('resumeError', { reason: t(`resumeErrorReason.${refusal}`) })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The block, by state. */
export function FirstIndexBlock({
  repoRef,
  view,
  canResume,
}: {
  repoRef: string;
  view: CodeFirstIndexDTO;
  canResume: boolean;
}) {
  if (view.state === 'running') return <RunningBlock view={view} />;
  return <FailedBlock repoRef={repoRef} view={view} canResume={canResume} />;
}

/**
 * Re-reads the server-rendered rows while a first index runs (criterion 4), and
 * only while the tab is visible: the next stage is the service's to write, so
 * nothing in the browser can compute it. Mounted only while one runs, so a settled
 * page costs nothing.
 */
export function FirstIndexRefresher() {
  const router = useRouter();
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer === null) timer = setInterval(() => router.refresh(), FIRST_INDEX_REFRESH_MS);
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => (document.visibilityState === 'hidden' ? stop() : start());
    if (document.visibilityState !== 'hidden') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [router]);
  return null;
}
