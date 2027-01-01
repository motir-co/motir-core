'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useToast } from '@/components/ui/Toast';
import { readArchiveSet } from '@/components/pages/archive/archiveClient';
import type { PageArchiveSetDto } from '@/lib/dto/pages';

// DELETE… FROM THE PAGE ITSELF (MOTIR-13838) — design MOTIR-13837, panels 7–10.
// The live sub-pages that would go are read first (the read Archive… does); the
// confirm then always opens, because a delete never runs straight from the menu.
// A read that fails opens nothing and says so.
//
// A page that is deleted has no address, so the browser goes to `/pages` with
// this one REPLACED: Back does not return to a page that is gone.

export interface PageMenuDelete {
  /** The sub-pages are being read. */
  reading: boolean;
  /** What would go, while the confirm is open. */
  set: PageArchiveSetDto | null;
  start: () => Promise<void>;
  close: () => void;
  /** Leave for `/pages`. */
  leave: () => void;
  /** It was already deleted: say so, and leave. */
  leaveGone: () => void;
}

export function usePageMenuDelete(page: { id: string; title: string }): PageMenuDelete {
  const t = useTranslations('pages.archive.delete');
  const router = useRouter();
  const { toast } = useToast();
  const [reading, setReading] = useState(false);
  const [set, setSet] = useState<PageArchiveSetDto | null>(null);
  const inFlight = useRef(false);
  const { title } = page;

  const leave = () => router.replace('/pages');
  const leaveGone = () => {
    toast({ variant: 'info', title: t('live.gone', { title }) });
    leave();
  };

  const start = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setReading(true);
    const outcome = await readArchiveSet(page.id);
    inFlight.current = false;
    setReading(false);
    if (outcome.ok) setSet(outcome.result);
    else if (outcome.kind === 'gone') leaveGone();
    else toast({ variant: 'error', title: t('failed', { title }) });
  };

  return { reading, set, start, close: () => setSet(null), leave, leaveGone };
}
