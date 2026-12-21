import { Suspense } from 'react';
import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { requirePlatformStaffPage } from '@/lib/platform/pageGate';
import {
  toCapacityRaisedAlertWireDTO,
  toPlatformAlarmWireDTO,
} from '@/lib/mappers/platformAlarmMappers';
import { platformAlarmReadService } from '@/lib/services/platformAlarmReadService';
import { AlarmsBoard, type AlarmsBoardView } from './_components/AlarmsBoard';
import { AlarmsSkeleton } from './_components/AlarmsSkeleton';

/**
 * THE CONSOLE'S ALARMS PAGE (MOTIR-13116, design MOTIR-13114,
 * `platform-admin/design-notes.md` § _AMENDMENT 2026-12-21 — Alarms_): every
 * operational alarm, the ones that are firing first and then the ones that ended.
 * Every platform staff role reads it; anyone else gets the gate's 404, as for every
 * console page. Read-only: nothing here acknowledges, mutes or changes an alarm.
 *
 * `?alarm=<id>` is where an alarm notification lands: that alarm's row is ringed,
 * and an ended one older than the first window is loaded with the page.
 *
 * No `loading.tsx`: a boundary above a page that 404s fixes the status at 200. The
 * header paints at once; the read waits under the in-page `<Suspense>`.
 */

export const metadata: Metadata = { title: 'Alarms' };

/** Never cached — a firing alarm is this minute's. */
export const dynamic = 'force-dynamic';

export default async function AdminAlarmsPage({
  searchParams,
}: {
  searchParams: Promise<{ alarm?: string }>;
}) {
  await requirePlatformStaffPage('support');
  const t = await getTranslations('platformAdmin.alarms');
  const { alarm } = await searchParams;

  return (
    <div className="mx-auto flex max-w-[72rem] flex-col gap-4 px-6 py-6">
      <p className="font-sans text-xs tracking-wide text-(--el-text-secondary)">{t('eyebrow')}</p>
      <div className="flex flex-col gap-2">
        <h1 className="font-serif text-2xl text-(--el-text)">{t('title')}</h1>
        <p className="max-w-prose font-sans text-sm text-(--el-text-secondary)">{t('subtitle')}</p>
      </div>
      <Suspense fallback={<AlarmsSkeleton />}>
        <AlarmsSection focusId={alarm && alarm.length <= 64 ? alarm : null} />
      </Suspense>
    </div>
  );
}

/**
 * Read the alarms. A failed read becomes `null` — the board's error state — and
 * is NEVER an empty list: an empty list would read as "no alarm is firing". The
 * error is logged, not rendered.
 */
async function readView(focusId: string | null): Promise<AlarmsBoardView | null> {
  try {
    const page = await platformAlarmReadService.readPage({ focusId: focusId ?? undefined });
    return {
      current: page.current.map(toPlatformAlarmWireDTO),
      past: page.past.map(toPlatformAlarmWireDTO),
      pastTotal: page.pastTotal,
      nextCursor: page.nextCursor,
      capacityRaised: page.capacityRaised.map(toCapacityRaisedAlertWireDTO),
    };
  } catch (err) {
    console.error('[admin/alarms] the alarms read failed', {
      detail: err instanceof Error ? err.message.slice(0, 300) : 'unknown',
    });
    return null;
  }
}

async function AlarmsSection({ focusId }: { focusId: string | null }) {
  const view = await readView(focusId);
  return <AlarmsBoard view={view} focusId={focusId} readAt={new Date().toISOString()} />;
}
