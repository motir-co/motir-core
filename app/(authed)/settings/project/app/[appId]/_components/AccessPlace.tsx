'use client';

import { useTranslations } from 'next-intl';

// The app's own surface's ACCESS PLACE (Story MOTIR-13134 · MOTIR-13452, design
// MOTIR-13133 §16.3): the one place under the App surface header, for the setting of who
// can open the app.
//
// ⚠️ IT IS EMPTY ON PURPOSE. A labelled region with nothing inside: no control, no link,
// no text, no state of its own and nothing focusable. The work that claims the place by
// its name fills it. The surface draws no other place.
export function AccessPlace() {
  const t = useTranslations('settings.appSurface');
  return (
    <div
      role="region"
      aria-label={t('accessPlace')}
      data-testid="app-surface-access-place"
      className="min-h-28 rounded-(--radius-card) border border-dashed border-(--el-border-strong) p-(--spacing-card-padding-12)"
    />
  );
}
