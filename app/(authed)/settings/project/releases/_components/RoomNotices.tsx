'use client';

import { useTranslations } from 'next-intl';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import type { ReleaseRefusal } from '@/lib/releases/client';

// The answer to a write that did not happen (Story MOTIR-7138 · MOTIR-13855). A FAILURE
// could succeed on a second attempt and offers one. A REFUSAL is the server's answer, in
// the room's own words, and offers none.

export function WriteNotice({
  refusal,
  failedMessage,
  onRetry,
}: {
  refusal: ReleaseRefusal;
  /** What to say when the write failed, or was refused for a reason the room has no words for. */
  failedMessage: string;
  onRetry: () => void;
}) {
  const t = useTranslations('settings.releases');
  if (refusal.kind === 'versionTaken' || refusal.kind === 'released') {
    return (
      <div
        role="alert"
        className="flex gap-2.5 rounded-(--radius-card) border border-(--el-border-soft) bg-(--el-tint-peach) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-xs leading-relaxed text-(--el-text-strong)"
      >
        <TriangleAlert className="mt-px size-[15px] shrink-0 text-(--el-text-strong)" aria-hidden />
        <p className="m-0 min-w-0">
          {refusal.kind === 'versionTaken'
            ? t('refused.versionTaken', { version: refusal.version })
            : t('refused.released')}
        </p>
      </div>
    );
  }
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2.5 text-xs text-(--el-text)">
      <TriangleAlert className="size-[14px] shrink-0 text-(--el-danger-on-surface)" aria-hidden />
      <span>{failedMessage}</span>
      {refusal.kind === 'failed' ? (
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<RefreshCw className="size-[13px]" aria-hidden />}
          onClick={onRetry}
        >
          {t('form.retry')}
        </Button>
      ) : null}
    </div>
  );
}
