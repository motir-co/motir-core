'use client';

import { useTranslations } from 'next-intl';
import { OverlayExitButton } from '@/components/ui/OverlayExitButton';

// THE BAR THE WINDOW'S WAITING SCREENS CARRY (MOTIR-12923 · design MOTIR-12924,
// `design/ai-chat/planning-window--close-on-wait.mock.html`).
//
// ⚠️ WHY THIS EXISTS. `PlanningWorkspaceOverlay` turns the dialog's own close
// button off (`hideClose`) because the workspace carries its own `✕ Close  Esc`
// in `PlanningWorkspaceHost`. The overlay draws two other screens INSTEAD of the
// host — the reading state and the indexing wait — and neither drew a control, so
// a window that said *you can close this* offered nothing to press.
//
// This is the host's own bar (same markup, same place, same control) minus the
// project name, which those two screens never carried. Because it is the same
// `OverlayExitButton` at the same top-left position, the ✕ does not move when the
// window goes reading → waiting → open workspace.
//
// ⚠️ `onClose` IS THE OVERLAY'S `requestClose`, never a second close. Close, Esc
// and Back arrive at the one function, so the close guard is asked once per
// attempt and the page the person opened the window from is the page they land on.

export function PlanningWaitBar({
  onClose,
  describedBy,
}: {
  onClose: () => void;
  /** The id of the sentence that says what closing does, when the screen has one. */
  describedBy?: string;
}) {
  const t = useTranslations('planningWorkspace');
  return (
    <div
      data-testid="planning-wait-bar"
      className="relative flex flex-none items-center gap-3 border-b border-(--el-border-soft) bg-(--el-surface) px-4 py-2"
    >
      <OverlayExitButton
        onClose={onClose}
        label={t('close')}
        escLabel={t('escKey')}
        describedBy={describedBy}
      />
    </div>
  );
}
