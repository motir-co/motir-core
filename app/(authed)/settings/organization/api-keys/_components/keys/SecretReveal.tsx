'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Copy, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Notice } from '../Notice';

// THE ONCE-ONLY SECRET (MOTIR-12941 · design/api-keys P13). The `sk-` secret is
// shown here and nowhere else: it lives in the parent's component state from the
// mint response and is cleared when this dialog closes — never in a URL, storage, a
// re-read or the key list, and not in this component's own state either (it is only
// ever a prop). After "I've saved it", or a reload, there is no panel to find.

export function SecretReveal({ secret, onClose }: { secret: string; onClose: () => void }) {
  const t = useTranslations('apiKeys.keys.reveal');
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');

  async function copySecret() {
    try {
      await navigator.clipboard.writeText(secret);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  }

  return (
    <Modal
      open
      onOpenChange={(open) => (!open ? onClose() : undefined)}
      title={t('title')}
      size="md"
      className="max-w-[42rem]"
    >
      <div className="flex flex-col gap-3" data-testid="secret-reveal">
        <Notice tone="peach" role="alert" icon={<TriangleAlert className="h-4 w-4" />}>
          {t('warning')}
        </Notice>
        <div className="flex items-center gap-2 rounded-(--radius-input) border border-(--el-border) bg-(--el-surface) px-(--spacing-input-x) py-(--spacing-input-y)">
          {/* `break-all`: the whole secret must be READABLE at every width. */}
          <code
            data-testid="secret-value"
            aria-label={t('label')}
            className="min-w-0 flex-1 font-mono text-xs break-all text-(--el-text)"
          >
            {secret}
          </code>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            leftIcon={
              copy === 'copied' ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />
            }
            onClick={() => void copySecret()}
          >
            {copy === 'copied' ? t('copied') : t('copy')}
          </Button>
        </div>
        <p
          aria-live="polite"
          data-testid="secret-copy-status"
          className="min-h-4 font-sans text-xs text-(--el-text-secondary)"
        >
          {copy === 'copied' ? t('copiedLive') : copy === 'failed' ? t('copyFailed') : ''}
        </p>
        <Modal.Footer>
          <Button type="button" variant="primary" onClick={onClose}>
            {t('done')}
          </Button>
        </Modal.Footer>
      </div>
    </Modal>
  );
}
