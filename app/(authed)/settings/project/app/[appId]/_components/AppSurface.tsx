'use client';

import { useTranslations } from 'next-intl';
import { Card } from '@/components/ui/Card';
import type { ProjectAppSurfaceDto } from '@/lib/dto/projectAppSurface';
import { AccessPlace } from './AccessPlace';
import { CreditBlock } from './CreditBlock';
import { ExpiryBlock } from './ExpiryBlock';

// THE APP'S OWN SURFACE (Story MOTIR-13134 · MOTIR-13452, design MOTIR-13133 §16): the
// app's name, the App surface header (the Credit block and, where the app carries an
// expiry, the Expiry block) and the one Access place under it.
//
// ⚠️ IT DRAWS NO LABELLED REGION OF ITS OWN. The page's Suspense wrapper is the surface's
// one region, named for the app details; the Access place is the only region in here.
//
// ⚠️ PROPS DOWN, NOTHING FETCHED. Every value is a field of the read's DTO. While the
// build is still being set up the header says so and draws no Expiry block.

/** The surface's level-1 heading: the app's name. Shared with the read error. */
export function AppSurfaceName({ name }: { name: string }) {
  return (
    <header className="flex flex-col gap-1">
      <h1 className="font-serif text-3xl font-semibold text-(--el-text)">{name}</h1>
    </header>
  );
}

export function AppSurface({ name, starting, expiresAt, credit }: ProjectAppSurfaceDto) {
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
      <AccessPlace />
    </div>
  );
}
