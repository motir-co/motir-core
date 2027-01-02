'use client';

import { useTranslations } from 'next-intl';
import { ArrowRight, CheckCircle2, CircleStop, XCircle } from 'lucide-react';
import { WarmButton as Button } from '@/components/onboarding/layout/WarmButton';
import { Spinner } from '@/components/ui/Spinner';
import { cn } from '@/lib/utils/cn';
import { Footer } from './ConnectStep';
import { IssueReasons } from './IssueReasons';
import { useImportRun } from './useImportRun';
import type { ConnectionConfig, ImportState, Mapping } from './importClient';

/**
 * The import RUN step — starts the import and shows how far it is in a live
 * `aria-live` counts region (design Panel 4). The import runs in the background
 * (MOTIR-13898): this step only reads it, so leaving the page does not end it and
 * Stop is a request of its own. Terminal states: complete / partial failure /
 * failed / stopped, each offering the right next action.
 */
export function RunStep({
  importId,
  start,
  project,
  onContinue,
  continueLabel,
  onNewImport,
}: {
  importId: string;
  /** What to run the import with, or null to follow one that is already running:
   *  the page was opened again, and the connection details are not here. */
  start: { connection: ConnectionConfig; mapping: Mapping } | null;
  project: { id: string; name: string };
  /** When the importer runs inside the migrate wizard (MOTIR-8254, design
   *  Revision 6, Panel 4f): the finished state's action continues the wizard
   *  instead of leaving for the backlog, which would end onboarding half way. */
  onContinue?: () => void;
  continueLabel?: string;
  /** Back to the first step for a new import. */
  onNewImport: () => void;
}) {
  const t = useTranslations('import');
  const { run, startError, stopping, stop, runAgain } = useImportRun(importId, start);

  const counts = run?.counts ?? { created: 0, updated: 0, skipped: 0, failed: 0 };
  const done = counts.created + counts.updated;
  // Progress is every issue the run has dealt with, out of every issue in the
  // plan: a run that goes on after a stop passes over the ones already imported.
  const processed = done + counts.skipped + counts.failed;
  const total = Math.max(run?.plannedCount ?? 0, processed);
  // Full navigation (not next/Link) so the destination re-reads server-side and
  // never serves a stale Router-Cache payload after the import write (notes #134).
  const issuesHref = '/backlog';

  /** Run the import again, or begin a new one where this page cannot. */
  const again = (label: string, variant?: 'secondary') => (
    <Button variant={variant} onClick={start ? runAgain : onNewImport}>
      {start ? label : t('run.newImport')}
    </Button>
  );
  const leave = onContinue ? (
    <Button onClick={onContinue} rightIcon={<ArrowRight className="size-4" />}>
      {continueLabel}
    </Button>
  ) : (
    <a href={issuesHref}>
      <Button>{t('run.viewBacklog')}</Button>
    </a>
  );

  // Counts region — always present, aria-live so the advancing totals are heard.
  const countsRegion = (
    <p role="status" aria-live="polite" className="text-sm text-(--el-text)">
      {t('run.counts', { created: counts.created, updated: counts.updated, failed: counts.failed })}
    </p>
  );

  if (!startError && (!run || run.status === 'running')) {
    return (
      <section className="flex flex-col gap-6">
        <div className="flex flex-col items-center gap-4 rounded-(--radius-card) border border-(--el-border) p-8 text-center">
          <Spinner size="lg" />
          <p className="text-base font-medium text-(--el-text-strong)">
            {t('run.importing', { ref: project.name })}
          </p>
          <p className="text-sm text-(--el-text-muted) tabular-nums">
            {t('run.progress', { done: processed, total })}
          </p>
          <ProgressBar value={processed} total={total} />
          {countsRegion}
          <p className="text-xs text-(--el-text-tertiary)">{t('run.runningNote')}</p>
        </div>
        <LiveLog log={run?.progress.log ?? []} label={t('run.logLabel')} />
        <Footer>
          <Button variant="secondary" onClick={stop} disabled={!run || stopping}>
            {stopping ? t('run.stopping') : t('run.stop')}
          </Button>
          <span />
        </Footer>
      </section>
    );
  }

  const errorCode = startError ?? (run?.status === 'failed' ? run.progress.errorCode : null);
  if (!run || errorCode) {
    return (
      <TerminalState
        icon={<XCircle className="size-6 text-(--el-danger)" />}
        tint="bg-(--el-tint-rose)"
        title={t('run.failedTitle')}
        body={
          errorCode === 'IMPORT_SOURCE_NOT_CONNECTED'
            ? t('errors.notConnected')
            : t('errors.generic')
        }
        action={again(t('run.retry'))}
      />
    );
  }

  // Issues that came in without everything the source holds: not failures, so
  // nothing else names them. Every run reports every issue, and one still
  // incomplete is reported again, so this run's list is the whole list.
  const { incomplete } = run.progress;
  const incompleteIssues =
    incomplete.length > 0 ? (
      <IssueReasons
        title={t('run.incompleteTitle', { count: incomplete.length })}
        hint={t('run.incompleteHint')}
        tint="bg-(--el-tint-peach)"
        issues={incomplete}
      />
    ) : null;
  const ended = (action: React.ReactNode) => (
    <div className="flex flex-wrap items-center justify-center gap-3">
      {action}
      {leave}
    </div>
  );
  if (run.status === 'stopped') {
    return (
      <TerminalState
        icon={<CircleStop className="size-6 text-(--el-text-strong)" />}
        tint="bg-(--el-tint-sky)"
        title={t('run.stoppedTitle')}
        body={t('run.stoppedBody', { done: processed, total, project: project.name })}
        action={ended(again(t('run.importRest'), 'secondary'))}
      >
        {countsRegion}
        {incompleteIssues}
      </TerminalState>
    );
  }
  if (counts.failed > 0) {
    return (
      <TerminalState
        icon={<CheckCircle2 className="size-6 text-(--el-warning)" />}
        tint="bg-(--el-tint-peach)"
        title={t('run.partialTitle', { done, total: done + counts.failed, failed: counts.failed })}
        body={t('run.partialBody')}
        action={ended(again(t('run.retry'), 'secondary'))}
      >
        {countsRegion}
        {incompleteIssues}
      </TerminalState>
    );
  }

  return (
    <TerminalState
      icon={<CheckCircle2 className="size-6 text-(--el-success)" />}
      tint="bg-(--el-tint-mint)"
      title={t('run.completeTitle', {
        count: counts.created + counts.updated,
        project: project.name,
      })}
      body={t('run.completeBody', {
        created: counts.created,
        updated: counts.updated,
        skipped: counts.skipped,
      })}
      action={leave}
    >
      {countsRegion}
      {incompleteIssues}
    </TerminalState>
  );
}

function ProgressBar({ value, total }: { value: number; total: number }) {
  const pct = Math.min(100, Math.round((value / Math.max(total, 1)) * 100));
  return (
    <div
      className="h-2 w-full max-w-[24rem] overflow-hidden rounded-full bg-(--el-muted)"
      role="progressbar"
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className="h-full bg-(--el-progress-fill) transition-[width]"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/** The per-issue echo — decorative (`aria-hidden`), since the counts
 *  region already announces the same totals to a screen reader. */
function LiveLog({ log, label }: { log: ImportState['progress']['log']; label: string }) {
  if (log.length === 0) return null;
  return (
    <div
      aria-hidden
      className="max-h-40 overflow-y-auto rounded-(--radius-card) border border-(--el-border) p-(--spacing-card-padding-12)"
    >
      <span className="sr-only">{label}</span>
      <ul className="flex flex-col gap-0.5 font-mono text-xs">
        {log.map((entry, i) => (
          <li key={`${entry.externalId}-${i}`} className="flex items-center gap-2">
            <span
              className={cn(
                entry.failed
                  ? 'text-(--el-danger)'
                  : entry.plan === 'create'
                    ? 'text-(--el-success)'
                    : entry.plan === 'update'
                      ? 'text-(--el-info)'
                      : 'text-(--el-text-muted)',
              )}
            >
              {entry.failed ? 'Failed' : entry.plan}
            </span>
            <span className="text-(--el-text-muted)">{entry.externalId}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TerminalState({
  icon,
  tint,
  title,
  body,
  action,
  children,
}: {
  icon: React.ReactNode;
  tint: string;
  title: string;
  body: string;
  action: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <section className="flex flex-col items-center gap-4 py-8 text-center">
      <span className={cn('flex size-14 items-center justify-center rounded-full', tint)}>
        {icon}
      </span>
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold text-(--el-text-strong)">{title}</h2>
        <p className="max-w-[36rem] text-sm text-(--el-text-muted)">{body}</p>
      </div>
      {children}
      <div className="pt-2">{action}</div>
    </section>
  );
}
