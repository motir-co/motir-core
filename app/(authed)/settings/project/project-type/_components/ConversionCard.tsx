'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConversionNotice } from './ConversionNotice';

// The Project type room's one card (MOTIR-13096, design notes §15): what a regular
// project is, that the change is one-way, and the control that opens the notice.
//
// `canConvert` decides only whether the control is DRAWN. The server action refuses
// anyone without the room's write key, whatever this renders.
export function ConversionCard({
  projectId,
  canConvert,
}: {
  projectId: string;
  canConvert: boolean;
}) {
  const t = useTranslations('settings.projectType.conversionCard');
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLButtonElement>(null);

  return (
    <section
      role="region"
      aria-labelledby="conversion-card-heading"
      data-testid="project-type-conversion-place"
    >
      <Card data-testid="conversion-card">
        <div className="flex flex-col gap-3">
          <h2
            id="conversion-card-heading"
            className="font-serif text-lg font-semibold text-(--el-text)"
          >
            {t('heading')}
          </h2>
          <p className="font-sans text-sm text-(--el-text-secondary)">{t('line')}</p>
          {canConvert ? (
            <div>
              <Button ref={control} variant="secondary" onClick={() => setOpen(true)}>
                {t('control')}
              </Button>
            </div>
          ) : null}
        </div>
      </Card>
      {/* Mounted per opening, so a cancelled attempt leaves nothing behind. */}
      {open ? (
        <ConversionNotice
          projectId={projectId}
          canConvert={canConvert}
          onCancel={() => setOpen(false)}
          // No Modal.Trigger opened it, so Radix has nothing to return focus to.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            control.current?.focus();
          }}
        />
      ) : null}
    </section>
  );
}
