'use client';

import { useCallback, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/Modal';
import { IssueQuickViewPanel } from '@/app/(authed)/items/_components/IssueQuickViewPanel';
import { useQuickViewRead } from '@/components/workItems/useQuickViewRead';

// The roadmap-canvas WORK-ITEM QUICK-VIEW (Subtask 7.20.11 / MOTIR-1352) — the
// peek the canvas "View" button opens for a work-item node, per the 7.20.10
// design (design/roadmap/design-notes.md → "Canvas detail surfaces"). It REUSES
// the shipped /items peek surface VERBATIM (notes.html #82 — reuse the real
// component, never a stylized stand-in): the same components/ui/Modal shell
// (size="xl", the h-[680px]/82vh two-column dialog) wrapping the same
// IssueQuickViewPanel body (header + scrollable description + core-fields rail,
// read-only), fed by the same GET /api/work-items/peek read → QuickViewData. No
// new endpoint, no hand-rolled modal.
//
// The ONE difference from the /items IssueQuickViewController is what drives it:
// the /items peek lives in the `?peek=` URL (shareable, reload-safe across a list
// route), but the roadmap canvas is a reusable, route-agnostic foundation, so its
// peek is driven by LOCAL state — `peekKey` in + `onClose` out (passed through to
// the panel's close affordances). Same open-immediately-then-stream shape: the
// modal frame + skeleton render the instant `peekKey` is set, and the fields
// stream in over the wire.

export function WorkItemQuickView({
  peekKey,
  onClose,
  onEdited,
  overlayClassName,
}: {
  /** The work item's identifier (e.g. `MOTIR-12`) to peek, or null when closed. */
  peekKey: string | null;
  /** Close the peek — wired to the panel's × / "Close" and the modal's Esc/backdrop. */
  onClose: () => void;
  /**
   * MOTIR-2563 — fired on close when a rail edit was confirmed while the peek was
   * open, so the CANVAS can re-read the node it peeked.
   *
   * The /items driver answers the same question with `router.refresh()`, and that
   * is exactly why this one cannot: the canvas is a CLIENT ISLAND seeded from its
   * own state, so a route refresh does not reach it (the page-state contract,
   * case 3). It needs an explicit refetch, which only its owner can perform —
   * hence a callback rather than a refresh in here.
   */
  onEdited?: () => void;
  /**
   * The scrim's class, forwarded to `Modal`. A quick view STACKED over another open
   * `Modal` passes `z-50` (Story MOTIR-5996 · MOTIR-6000; design-notes § 28, DECISION 6):
   * `Modal` draws its scrim at `z-40` and its panel at `z-50`, so a second Modal's scrim
   * would otherwise paint BENEATH the first one's panel and leave it at full ink.
   */
  overlayClassName?: string;
}) {
  const t = useTranslations('issueViews');
  // Null until the first read for the open key lands, so the skeleton holds; the SAME
  // read the /items driver makes, kept current while open.
  const showing = useQuickViewRead(peekKey);
  const editedRef = useRef(false);
  const markEdited = useCallback(() => {
    editedRef.current = true;
  }, []);
  // Re-read on CLOSE, once, and only if something was written — the same
  // decision the /items driver implements (design panel 12). Wrapping the
  // caller's `onClose` is what makes both peeks behave identically; a signal
  // added to one driver and not the other is how the canvas peek silently
  // becomes a different product.
  const closeAndSettle = useCallback(() => {
    const edited = editedRef.current;
    editedRef.current = false;
    onClose();
    if (edited) onEdited?.();
  }, [onClose, onEdited]);

  if (!peekKey) return null;

  return (
    <Modal
      open
      onOpenChange={(next) => {
        if (!next) closeAndSettle();
      }}
      hideClose
      size="xl"
      overlayClassName={overlayClassName}
      srTitle={t('quickViewDialogLabel', { key: peekKey })}
      className="h-[680px] max-h-[82vh] w-[90vw] p-0"
    >
      {/* modal-scroll-container: measured 1280x700, tallest = the ready peek; the panel pins its own height and IssueQuickViewPanel's two columns scroll, panel 574px */}
      {showing === null ? (
        <IssueQuickViewPanel state="loading" peekKey={peekKey} onClose={closeAndSettle} />
      ) : showing.status === 'notfound' ? (
        <IssueQuickViewPanel state="notfound" peekKey={peekKey} onClose={closeAndSettle} />
      ) : (
        // KEYED BY THE ITEM (MOTIR-2566). A blocker link inside the peek SWAPS the
        // peeked item without unmounting this panel, and the rail's editors seed
        // their state from the payload once (`useState(initial)`), so an unkeyed
        // panel would carry the previous item's chips, overrides and
        // acknowledged `updatedAt` onto the new one. The key makes a swap a
        // remount, which is what the seeded state assumes.
        <IssueQuickViewPanel
          key={showing.data.identifier}
          state="ready"
          data={showing.data}
          onClose={closeAndSettle}
          onEdited={markEdited}
        />
      )}
    </Modal>
  );
}
