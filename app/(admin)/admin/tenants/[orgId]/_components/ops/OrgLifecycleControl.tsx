'use client';

import { useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Check, CircleCheck, Loader, Lock, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { useToast } from '@/components/ui/Toast';
import {
  reactivateOrganizationAction,
  retrySelfServeKeyRevokeAction,
  suspendOrganizationAction,
} from '../../lifecycleActions';
import { ReasonConfirmDialog } from './ReasonConfirmDialog';

/**
 * SUSPEND / REACTIVATE — design `platform-admin` AMENDMENT 2026-10-03 Panel 3a/3c
 * (MOTIR-752; the writes are MOTIR-748's `lifecycleActions.ts`).
 *
 * Suspend is the heavy one: the consequence list, the org's slug typed back, a
 * reason, and the danger fill. Reactivate is a reason and a secondary button with
 * a check glyph — the design system has no success-filled button, and the success
 * hue is carried by the Active pill the action produces.
 *
 * ⚠️ THIS ISLAND OWNS NO ORGANIZATION STATE. The status card, the header pill and
 * the audit slice are server-rendered and the actions `revalidatePath` the org
 * page, so they re-read (CLAUDE.md's page-state contract, case 2). It holds a
 * dialog flag and the one-line RESULT of the self-serve key revoke the suspension
 * ran (design `api-keys` § AMENDMENT — Suspend-result line, Panel P18): that
 * answer exists only in the action's return, so it cannot be re-read from the
 * server, and a failed one carries the retry.
 */

/** What the key revoke did, as the line under the status card says it. */
type KeyLine =
  | { kind: 'revoked'; count: number; retried: boolean }
  | { kind: 'failed'; again: boolean };
export interface OrgLifecycleControlProps {
  orgId: string;
  name: string;
  slug: string;
  suspended: boolean;
  memberCount: number;
  workspaceCount: number;
}

export function OrgLifecycleControl({
  orgId,
  name,
  slug,
  suspended,
  memberCount,
  workspaceCount,
}: OrgLifecycleControlProps) {
  const t = useTranslations('platformAdmin.ops');
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [keyLine, setKeyLine] = useState<KeyLine | null>(null);
  const [retrying, startRetry] = useTransition();

  function retryKeys() {
    startRetry(async () => {
      const result = await retrySelfServeKeyRevokeAction(orgId);
      if (result.ok) {
        setKeyLine({ kind: 'revoked', count: result.result.revoked, retried: true });
        return;
      }
      if (result.code === 'KEYS_REVOKE_FAILED') {
        setKeyLine({ kind: 'failed', again: true });
        return;
      }
      toast({ variant: 'error', title: t('failedTitle'), description: t(`error.${result.code}`) });
    });
  }

  function confirm(reason: string) {
    startTransition(async () => {
      const result = suspended
        ? await reactivateOrganizationAction(orgId, { reason })
        : await suspendOrganizationAction(orgId, { reason });
      if (result.ok) {
        // Only a suspend carries a key revoke answer; a reactivation clears the line.
        const revoke = suspended
          ? undefined
          : (result.result as { selfServeKeyRevoke?: { revoked: number } | null })
              .selfServeKeyRevoke;
        setKeyLine(
          suspended
            ? null
            : revoke
              ? { kind: 'revoked', count: revoke.revoked, retried: false }
              : { kind: 'failed', again: false },
        );
        toast({
          variant: 'success',
          title: suspended
            ? t('result.reactivated', { org: name })
            : t('result.suspended', { org: name }),
        });
        setOpen(false);
        return;
      }
      toast({
        variant: 'error',
        title: t('failedTitle'),
        description: t(`error.${result.code}`),
      });
    });
  }

  return (
    <>
      {suspended ? (
        <Button
          variant="secondary"
          leftIcon={<CircleCheck aria-hidden className="h-4 w-4" />}
          onClick={() => setOpen(true)}
        >
          {t('reactivate.button')}
        </Button>
      ) : (
        <Button
          variant="danger"
          leftIcon={<Lock aria-hidden className="h-4 w-4" />}
          onClick={() => setOpen(true)}
        >
          {t('suspend.button')}
        </Button>
      )}

      {open && !suspended ? (
        <ReasonConfirmDialog
          title={t('suspend.title', { org: name })}
          confirmLabel={t('suspend.confirm', { org: name })}
          confirmVariant="danger"
          typedSlug={slug}
          pending={pending}
          onCancel={() => setOpen(false)}
          onConfirm={confirm}
        >
          <div className="flex flex-col gap-2 font-sans text-sm text-(--el-text)">
            <p>{t('suspend.lead')}</p>
            <ul className="flex list-disc flex-col gap-1 pl-5">
              <li>
                {t('suspend.c1', {
                  members: memberCount,
                  workspaces: workspaceCount,
                })}
              </li>
              <li>{t('suspend.c2')}</li>
              <li>{t('suspend.c3')}</li>
            </ul>
          </div>
        </ReasonConfirmDialog>
      ) : null}

      {open && suspended ? (
        <ReasonConfirmDialog
          title={t('reactivate.title', { org: name })}
          description={t('reactivate.body', { members: memberCount })}
          confirmLabel={t('reactivate.confirm', { org: name })}
          pending={pending}
          onCancel={() => setOpen(false)}
          onConfirm={confirm}
        />
      ) : null}

      {suspended && keyLine ? (
        <KeyRevokeLine line={keyLine} retrying={retrying} onRetry={retryKeys} />
      ) : null}
    </>
  );
}

function KeyRevokeLine({
  line,
  retrying,
  onRetry,
}: {
  line: KeyLine;
  retrying: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations('platformAdmin.ops.keyRevoke');
  const failed = line.kind === 'failed';
  const text = retrying
    ? t('retrying')
    : line.kind === 'revoked'
      ? line.retried
        ? t('retried', { count: line.count })
        : line.count === 0
          ? t('revokedZero')
          : t('revoked', { count: line.count })
      : line.again
        ? t('failedAgain')
        : t('failed');
  const tone =
    failed && !retrying
      ? 'bg-(--el-tint-rose)'
      : retrying
        ? 'bg-(--el-tint-sky)'
        : 'bg-(--el-tint-mint)';
  return (
    <div
      data-testid="ops-key-revoke"
      role={failed && !retrying ? 'alert' : 'status'}
      aria-live={failed && !retrying ? 'assertive' : 'polite'}
      className={`flex basis-full flex-wrap items-center justify-between gap-3 rounded-(--radius-card) border border-(--el-border-soft) px-(--spacing-control-x-12) py-(--spacing-control-y-8) font-sans text-sm text-(--el-text-strong) ${tone}`}
    >
      <span className="flex items-center gap-2">
        {retrying ? (
          <Loader aria-hidden className="h-4 w-4 animate-spin" />
        ) : failed ? (
          <TriangleAlert aria-hidden className="h-4 w-4" />
        ) : (
          <Check aria-hidden className="h-4 w-4" />
        )}
        {text}
      </span>
      {failed || retrying ? (
        <Button variant="secondary" size="sm" loading={retrying} onClick={onRetry}>
          {retrying ? t('retryPending') : t('retry')}
        </Button>
      ) : null}
    </div>
  );
}
