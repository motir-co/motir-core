'use client';

import { useId } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ChangeRunReadingDto } from '@/lib/dto/changeRun';
import { ActionFailedAlert } from './ActionFailedAlert';
import { ChangeComposer } from './ChangeComposer';
import { ChangeConversationReadError } from './ChangeConversationReadError';
import { ChangeConversationSkeleton } from './ChangeConversationSkeleton';
import { ChangeExpiredNotice } from './ChangeExpiredNotice';
import { ChangeRunStatus } from './ChangeRunStatus';
import { ChangeThread } from './ChangeThread';
import { useChangeConversation, type ChangeNotice } from './useChangeConversation';

// THE CHANGE CONVERSATION (Story MOTIR-9816 · MOTIR-13584; design/build-directly § 17). A
// directly built app keeps being changed by talking to Motir, on the build page, beside the
// preview. It is ONE thread per app, read from the server: Motir asks before it writes, a
// summary is confirmed before anything is written, and a confirmed change goes online by
// itself. Nothing here decides a permission or starts a run on its own: the routes do.

/** A send or a confirm the server refused, or that did not go through, said in its place. */
function ChangeNoticeLine({ notice, onRetry }: { notice: ChangeNotice; onRetry: () => void }) {
  const t = useTranslations('apps.change');
  if (notice.kind === 'failed') {
    return (
      <ActionFailedAlert message={t('actionFailed')} retryLabel={t('retry')} onRetry={onRetry} />
    );
  }
  return (
    <div
      role="alert"
      data-refusal={notice.kind}
      className="flex items-start gap-3 rounded-(--radius-card) border border-(--el-border) bg-(--el-surface) p-(--spacing-card-padding-12) text-sm text-(--el-text)"
    >
      <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-col gap-1 break-words">
        {notice.kind === 'running' ? (
          <>
            <p className="font-medium">{t('refusal.runningHeading')}</p>
            <p>{t('refusal.runningBody')}</p>
          </>
        ) : (
          <p>{t(notice.kind === 'budget' ? 'refusal.budgetBody' : 'refusal.noCreditBody')}</p>
        )}
      </div>
    </div>
  );
}

export interface ChangeConversationProps {
  projectId: string;
  /** The page's server render of whether this person may deploy, which is who may ask. */
  canDeploy: boolean;
  /** The page's server render of whether the app has expired. */
  appExpired: boolean;
  /** The first build's record, which the app's own page is addressed by. */
  buildRecordId: string | null;
  /** The app's current change as the server rendered it; null when it has none. */
  initialChangeRun: ChangeRunReadingDto | null;
}

export function ChangeConversation({
  projectId,
  canDeploy,
  appExpired,
  buildRecordId,
  initialChangeRun,
}: ChangeConversationProps) {
  const t = useTranslations('apps.change');
  const headingId = useId();
  const helpId = useId();
  const conversation = useChangeConversation(projectId);
  const { status, turns, notice, sending, confirming, awaitingReply } = conversation;
  // The server's word wins either way: the page's render may be older than a role change.
  const expired = appExpired || conversation.appExpired;
  const canAsk = canDeploy && conversation.canSend && !expired;
  const busy = sending || confirming;

  return (
    <section
      aria-labelledby={headingId}
      aria-describedby={helpId}
      aria-busy={status === 'loading' || undefined}
      data-testid="change-conversation"
      className="flex flex-col gap-4 border-t border-(--el-border) pt-5"
    >
      <header className="flex flex-col gap-1">
        <h2 id={headingId} className="text-base font-semibold text-(--el-text)">
          {t('title')}
        </h2>
        <p id={helpId} className="text-sm text-(--el-text-secondary)">
          {t('help')}
        </p>
      </header>
      {status === 'loading' ? <ChangeConversationSkeleton /> : null}
      {status === 'error' ? (
        <ChangeConversationReadError retry={conversation.reload} pending={conversation.reloading} />
      ) : null}
      {status === 'ready' ? (
        <>
          <ChangeThread
            labelledBy={headingId}
            turns={turns}
            thinking={awaitingReply || sending}
            confirmableSummaryTurnId={canAsk ? conversation.confirmableSummaryTurnId : null}
            canAnswer={canAsk}
            busy={busy || awaitingReply}
            confirming={confirming}
            onAnswer={(answer) => void conversation.send(answer)}
            onConfirm={conversation.confirm}
            runStatus={
              <ChangeRunStatus
                projectId={projectId}
                buildRecordId={buildRecordId}
                initial={initialChangeRun}
                startedJobId={conversation.runningChange?.jobId ?? null}
                canDeploy={canAsk}
                appExpired={expired}
                onStarted={conversation.reload}
                onSettled={conversation.reload}
              />
            }
          />
          {notice && canAsk ? (
            <ChangeNoticeLine notice={notice} onRetry={conversation.retry} />
          ) : null}
          {expired ? (
            <ChangeExpiredNotice />
          ) : (
            <ChangeComposer
              canAsk={canAsk}
              empty={turns.length === 0}
              waiting={awaitingReply || sending}
              onSend={conversation.send}
            />
          )}
        </>
      ) : null}
    </section>
  );
}
