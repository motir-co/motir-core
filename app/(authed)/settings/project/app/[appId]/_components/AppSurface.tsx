'use client';

import { useTranslations } from 'next-intl';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import type { ProjectAppSurfaceDto, ProjectAppSurfaceLiveDto } from '@/lib/dto/projectAppSurface';
import { AccessPlace, type AccessPlaceProps } from './AccessPlace';
import { CreditBlock } from './CreditBlock';
import { ExpiredBlock } from './ExpiredBlock';
import { ExpiryBlock } from './ExpiryBlock';

// THE APP'S OWN SURFACE (Story MOTIR-13134 · MOTIR-13452, design MOTIR-13133 §16): the
// app's name, the App surface header (the Credit block and, where the app carries an
// expiry, the Expiry block) and the one Access place under it.
//
// ⚠️ IT DRAWS NO LABELLED REGION OF ITS OWN. The page's Suspense wrapper is the surface's
// one region, named for the app details; the Access place is the only region in here.
//
// ⚠️ PROPS DOWN, NOTHING FETCHED. Every value is a field of the read's DTO, beside the three
// the Access place takes to read and write who can open the app (MOTIR-13610). While the
// build is still being set up the header says so and draws no Expiry block.

/**
 * The surface's level-1 heading: the app's name, and for an app that was taken down the
 * Expired pill beside it, wrapping under a long name. Shared with the read error.
 */
export function AppSurfaceName({ name, expired = false }: { name: string; expired?: boolean }) {
  const t = useTranslations('settings.appSurface.expired');
  return (
    <header
      className={expired ? 'flex flex-wrap items-center gap-x-3 gap-y-1' : 'flex flex-col gap-1'}
    >
      <h1 className="font-serif text-3xl font-semibold text-(--el-text)">{name}</h1>
      {expired ? <Pill tone="archived">{t('pill')}</Pill> : null}
    </header>
  );
}

// ⚠️ AN EXPIRED APP DRAWS ITS NAME, THE EXPIRED PILL AND THE EXPIRED BLOCK, AND NOTHING ELSE
// (MOTIR-13404, design MOTIR-13403 §21): no App surface header, no Credit block, no Expiry
// block and no Access place, with nothing left where they were.
export function AppSurface(surface: ProjectAppSurfaceDto & AccessPlaceProps) {
  if (surface.expired === null) return <LiveAppSurface {...surface} />;
  return (
    <div className="flex flex-col gap-6" data-testid="app-surface">
      <AppSurfaceName name={surface.name} expired />
      <ExpiredBlock expired={surface.expired} />
    </div>
  );
}

function LiveAppSurface({
  name,
  starting,
  expiresAt,
  credit,
  projectKey,
  repositoryId,
  address,
}: ProjectAppSurfaceLiveDto & AccessPlaceProps) {
  const t = useTranslations('settings.appSurface');
  const showExpiry = expiresAt !== null && !starting;
  return (
    <div className="flex flex-col gap-6" data-testid="app-surface">
      <AppSurfaceName name={name} />
      <Card data-testid="app-surface-header">
        <div className="flex flex-col gap-3">
          {starting ? (
            <p className="text-xs text-(--el-text-secondary)" data-testid="app-surface-starting">
              {t('starting')}
            </p>
          ) : null}
          <div
            className={
              showExpiry
                ? 'grid grid-cols-1 gap-x-10 gap-y-4 md:grid-cols-2'
                : 'grid grid-cols-1 gap-y-4'
            }
          >
            <CreditBlock credit={credit} />
            {showExpiry ? <ExpiryBlock expiresAt={expiresAt} /> : null}
          </div>
        </div>
      </Card>
      {/* Keyed by the app it reads, so another app never shows the last one's access. */}
      <AccessPlace
        key={`${projectKey}/${repositoryId ?? ''}`}
        projectKey={projectKey}
        repositoryId={repositoryId}
        address={address}
      />
    </div>
  );
}
