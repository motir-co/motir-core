'use client';

import { Lock, TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { directDeployFailureLabel } from '@/lib/hosting/directDeployFailure';
import { ActionFailedAlert } from './ActionFailedAlert';
import type { BuildDeploy } from './buildPhase';
import { useDeployRetry } from './useDeployRetry';

/**
 * The app is built and is not online: why, what still runs, and Try again for a person who
 * may deploy. Anyone else reads who can, in the control's place; the server is the guard.
 * A deploy nobody can try again offers neither: the app has expired, or a later change has a
 * deploy of its own, which that change's turn in the conversation describes.
 * `deploy` is null for a build that was never given one, which has no reason to state.
 */
export function BuildDeployNotice({
  deploy,
  previousVersionRuns,
  retryable,
  canDeploy,
  onMoved,
}: {
  deploy: BuildDeploy | null;
  previousVersionRuns: boolean;
  retryable: boolean;
  canDeploy: boolean;
  onMoved: () => void;
}) {
  const t = useTranslations('apps.deploy');
  const ts = useTranslations('apps.stopped');
  const { busy, problem, press } = useDeployRetry(deploy?.id ?? null, onMoved);
  const reason = deploy ? directDeployFailureLabel(deploy.failureReason ?? '') : null;
  return (
    <>
      <Card role="alert" data-deploy="failed" tint="rose">
        <div className="flex items-start gap-3 text-(--el-text-strong)">
          <TriangleAlert aria-hidden className="mt-0.5 size-5 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col items-start gap-3 text-sm">
            {reason ? (
              <p className="break-words">
                {ts('reason', { reason: t(reason.labelKey, reason.values) })}
              </p>
            ) : null}
            {previousVersionRuns ? <p className="break-words">{t('previousVersion')}</p> : null}
            {!retryable ? null : canDeploy ? (
              <Button size="sm" loading={busy} disabled={busy} onClick={press}>
                {t('tryAgain')}
              </Button>
            ) : (
              <p className="flex items-start gap-2 break-words">
                <Lock aria-hidden className="mt-0.5 size-4 shrink-0" />
                {t('whoCan')}
              </p>
            )}
          </div>
        </div>
      </Card>
      {problem ? (
        <ActionFailedAlert
          message={t(problem === 'refused' ? 'refused' : 'actionFailed')}
          retryLabel={t('retry')}
          onRetry={press}
        />
      ) : null}
    </>
  );
}
