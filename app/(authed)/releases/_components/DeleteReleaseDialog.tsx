'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { Refusal } from '@/components/releases/Notices';
import { useReleases } from '@/components/releases/ReleasePicker';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import type { CardReleaseDto, ProjectReleaseDto } from '@/lib/dto/releases';
import type { Locale } from '@/lib/i18n/locales';
import { releasesClient, type ReleaseRefusal } from '@/lib/releases/client';
import { formatDate } from '@/lib/utils/datetime';
import { ReleaseCardsChoice, type CardsGoTo } from './ReleaseCardsChoice';
import { WriteNotice } from './RoomNotices';

// Deleting asks first (Story MOTIR-7138 · MOTIR-13855), and asks where the release's cards
// go when it has some (MOTIR-13922), per `design/releases/releases--read-and-delete.mock.html`
// panels 9 and 10.
//
// The number is read when the question opens, and nothing can be deleted before it is known.
// Three answers to the delete keep the question open for another choice: cards that came
// meanwhile, and a chosen release that takes none any more or is gone. Every other refusal
// takes the confirm button away, because the same attempt is refused again.

type Count = { kind: 'reading' } | { kind: 'failed' } | { kind: 'ready'; cards: number };
type Notice =
  | { kind: 'gotCards' }
  | { kind: 'notOpen'; version: string; next: CardReleaseDto | null }
  /** `next` is undefined when the open releases couldn't be read again. */
  | { kind: 'targetGone'; next: CardReleaseDto | null | undefined };

export function DeleteReleaseDialog({
  projectKey,
  release,
  onDeleted,
  onClose,
  onCloseAutoFocus,
}: {
  projectKey: string;
  release: ProjectReleaseDto;
  onDeleted: () => Promise<void>;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useTranslations('releases');
  const tc = useTranslations('cardRelease');
  const locale = useLocale() as Locale;
  const [count, setCount] = useState<Count>({ kind: 'reading' });
  const [goTo, setGoTo] = useState<CardsGoTo>({ kind: 'move', release: null });
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<ReleaseRefusal | null>(null);
  const [readAgain, setReadAgain] = useState(0);
  const releases = useReleases(projectKey, true, readAgain);
  const shown = useRef(true);

  const readCount = useCallback(async () => {
    // The release page's own read, so the two numbers are the same one.
    const result = await releasesClient.read(projectKey, release.id, 1);
    if (!shown.current) return;
    if (result.ok) setCount({ kind: 'ready', cards: result.data.progress.cards });
    // Gone, or out of reach: a second count is refused again.
    else if (result.refusal.kind === 'refused') setRefusal(result.refusal);
    else setCount({ kind: 'failed' });
  }, [projectKey, release.id]);

  useEffect(() => {
    shown.current = true;
    void readCount();
    return () => {
      shown.current = false;
    };
  }, [readCount]);

  const cards = count.kind === 'ready' ? count.cards : 0;
  // Moving is offered until it is known that there is nowhere to move them.
  const canMove =
    releases.state !== 'ready' ||
    releases.releases.some(({ id, open }) => open && id !== release.id);
  const target = canMove && goTo.kind === 'move' ? goTo.release : null;
  const chosen = cards === 0 || !canMove || goTo.kind === 'takeOut' || target !== null;

  const chooseAgain = (because: Notice) => {
    setNotice(because);
    setGoTo({ kind: 'move', release: null });
    setReadAgain((n) => n + 1);
  };

  const remove = async () => {
    setNotice(null);
    setRefusal(null);
    setPending(true);
    const result = await releasesClient.remove(
      projectKey,
      release.id,
      cards === 0 ? undefined : (target?.id ?? null),
    );
    if (result.ok) {
      await onDeleted();
      onClose();
      return;
    }
    const why = result.refusal;
    if (why.kind === 'hasCards') {
      setCount({ kind: 'ready', cards: why.cardCount });
      chooseAgain({ kind: 'gotCards' });
    } else if (why.kind === 'notOpen' && target) {
      chooseAgain({ kind: 'notOpen', version: target.version, next: why.nextOpenRelease });
    } else if (why.kind === 'refused' && target && why.missingReleaseId === target.id) {
      const now = await releasesClient.list(projectKey);
      chooseAgain({
        kind: 'targetGone',
        // The list has the planned ones first, soonest first.
        next: now.ok
          ? (now.data.find(({ id, open }) => open && id !== release.id) ?? null)
          : undefined,
      });
    } else {
      setRefusal(why);
    }
    setPending(false);
  };

  const sentence = (about: Notice): string => {
    if (about.kind === 'gotCards') return t('delete.gotCards');
    const next = about.next && {
      next: about.next.version,
      date: formatDate(about.next.releaseDate, locale),
    };
    if (about.kind === 'notOpen') {
      const { version } = about;
      const why = next
        ? tc('refused.notOpenNext', { version, ...next })
        : tc('refused.notOpen', { version });
      return `${t('delete.nothingDeleted')} ${why}`;
    }
    if (about.next === undefined) return t('delete.nothingDeleted');
    const why = next ? t('delete.targetGoneNext', next) : t('delete.targetGone');
    return `${t('delete.nothingDeleted')} ${why}`;
  };

  // A refusal is the whole answer. A failure keeps the question under it.
  const refused = refusal !== null && refusal.kind !== 'failed';
  const asking = !refused && cards > 0;

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      title={t('delete.title', { version: release.version })}
      description={t('delete.body')}
      role="alertdialog"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {refusal || notice || asking || count.kind !== 'ready' ? (
        <Modal.Body className="gap-4">
          {notice ? <Refusal>{sentence(notice)}</Refusal> : null}
          {!refused && count.kind === 'reading' ? (
            <p
              role="status"
              className="m-0 flex items-center gap-2 py-2 text-sm text-(--el-text-secondary)"
            >
              <Loader2 className="size-4 animate-spin" aria-hidden />
              {t('delete.counting')}
            </p>
          ) : null}
          {!refused && count.kind === 'failed' ? (
            <WriteNotice
              refusal={{ kind: 'failed' }}
              failedMessage={t('delete.countFailed')}
              onRetry={() => {
                setCount({ kind: 'reading' });
                void readCount();
              }}
            />
          ) : null}
          {asking ? (
            <ReleaseCardsChoice
              projectKey={projectKey}
              releaseId={release.id}
              cards={cards}
              releases={releases}
              canMove={canMove}
              goTo={goTo}
              disabled={pending}
              onChange={(next) => {
                setGoTo(next);
                // What failed was another choice.
                setRefusal(null);
              }}
            />
          ) : null}
          {refusal ? (
            <WriteNotice
              refusal={refusal}
              failedMessage={t('delete.failed')}
              onRetry={() => void remove()}
            />
          ) : null}
        </Modal.Body>
      ) : null}
      <Modal.Footer className="flex-wrap">
        <Button variant="secondary" disabled={pending} onClick={onClose}>
          {t('form.cancel')}
        </Button>
        {refusal ? null : (
          <Button
            variant="danger"
            loading={pending}
            disabled={pending || count.kind !== 'ready' || !chosen}
            onClick={() => void remove()}
          >
            {t('delete.confirm')}
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
}
