'use client';

import { useId } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Pill } from '@/components/ui/Pill';
import type {
  ProjectAppSurfaceCreditBand,
  ProjectAppSurfaceCreditDto,
} from '@/lib/dto/projectAppSurface';

// The app's own surface's CREDIT BLOCK (Story MOTIR-13134 · MOTIR-13452, design
// MOTIR-13133 §16.2): what the app has spent against its cap, as figures and as a meter.
//
// ⚠️ IT DECIDES NOTHING. The figures, the percentage, the band and the near-limit
// threshold all arrive on the read's DTO; this draws them with the catalogue's words.
//
// An app whose organisation has a plan has no cap (`cap` is null): the block then draws
// its label, the credits spent and whose credits they are — no meter, no percentage, no
// pill and no limit line.

const FILL: Record<ProjectAppSurfaceCreditBand, string> = {
  normal: 'bg-(--el-accent)',
  near_limit: 'bg-(--el-warning)',
  reached: 'bg-(--el-danger)',
};

function BandPill({ band }: { band: ProjectAppSurfaceCreditBand }) {
  const t = useTranslations('settings.appSurface.meter');
  if (band === 'normal') return null;
  return band === 'near_limit' ? (
    <Pill severity="warning">{t('near')}</Pill>
  ) : (
    <Pill severity="danger">{t('out')}</Pill>
  );
}

function BandLine({
  band,
  nearLimitPercent,
}: {
  band: ProjectAppSurfaceCreditBand;
  nearLimitPercent: number;
}) {
  const t = useTranslations('settings.appSurface.meter');
  if (band === 'normal') return null;
  return band === 'near_limit' ? (
    <p className="text-xs text-(--el-text-secondary)">
      {t('nearLine', { percent: nearLimitPercent })}
    </p>
  ) : (
    <p className="text-xs text-(--el-danger-on-surface)">{t('outLineFree')}</p>
  );
}

function Meter({
  credit,
  cap,
  labelledBy,
}: {
  credit: ProjectAppSurfaceCreditDto;
  cap: number;
  labelledBy: string;
}) {
  const width = Math.min(Math.max(credit.percent ?? 0, 0), 100);
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={cap}
      // The meter is full at the cap; the printed figures carry an overspend.
      aria-valuenow={Math.min(credit.spent, cap)}
      aria-labelledby={labelledBy}
      data-band={credit.band}
      className="h-2 w-full overflow-hidden rounded-(--radius-badge) bg-(--el-muted)"
    >
      <div className={`h-full ${FILL[credit.band]}`} style={{ width: `${width}%` }} />
    </div>
  );
}

export function CreditBlock({ credit }: { credit: ProjectAppSurfaceCreditDto }) {
  const t = useTranslations('settings.appSurface.credit');
  const format = useFormatter();
  const labelId = useId();
  const valueId = useId();
  const { cap } = credit;
  const spent = format.number(credit.spent);
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="app-surface-credit">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
        <span className="flex items-center gap-2 font-medium text-(--el-text)">
          <span id={labelId} className="whitespace-nowrap">
            {t('label')}
          </span>
          {cap === null ? null : <BandPill band={credit.band} />}
        </span>
        <span id={valueId} className="font-mono text-xs text-(--el-text)">
          {cap === null
            ? t('spentOnly', { spent })
            : t('value', { spent, cap: format.number(cap), percent: credit.percent ?? 0 })}
        </span>
      </div>
      {cap === null ? null : (
        <Meter credit={credit} cap={cap} labelledBy={`${labelId} ${valueId}`} />
      )}
      <p className="text-xs text-(--el-text-secondary)">
        {credit.source === 'plan' ? t('source.organisation') : t('source.free')}
      </p>
      {cap === null ? null : (
        <BandLine band={credit.band} nearLimitPercent={credit.nearLimitPercent} />
      )}
    </div>
  );
}
