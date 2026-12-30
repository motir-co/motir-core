'use client';

import { useEffect, useState } from 'react';
import type { QuickViewData, QuickViewDevelopment } from '@/lib/dto/quickView';
import { useReaderRoutes } from '@/lib/visitor/useReaderRoutes';

// THE QUICK VIEW'S READ, ONCE — for both of its drivers: `IssueQuickViewController`
// (the `?peek=` one) and `WorkItemQuickView` (the canvas and overlay one).
//
// Two reads, and they are not the same one:
//
//   · THE FIRST is the whole payload (`GET /api/work-items/peek`), once per key. The
//     rail's editors seed their state from it, so it is never replaced while the view
//     stays on that item.
//   · THE RE-READ is the pull-request state alone (`GET
//     /api/work-items/[id]/development`: the Development rows, and the To fix tag they
//     decide), for as long as the view is open (bug MOTIR-13801). Read once and never
//     again, a row kept saying "Conflicts with main" long after a push had resolved it,
//     and that pill stands where the new commit's checks should be.
//
// ⚠️ A RE-READ IS LAID OVER THE OPEN PAYLOAD, never swapped for it: only that state
// moves. So an edit in progress, a saved edit and the panel's own state are untouched,
// and an answer that moved nothing changes no state at all.

/** How often an open quick view re-reads its pull-request rows while the tab is visible. */
export const QUICK_VIEW_REREAD_MS = 15_000;

/** A re-read still out after this long is abandoned, so a hung one cannot end the cadence. */
export const QUICK_VIEW_REREAD_STALL_MS = 15_000;

export type QuickViewRead =
  | { key: string; status: 'ready'; data: QuickViewData }
  | { key: string; status: 'notfound' };

function isDevelopment(value: unknown): value is QuickViewDevelopment {
  const body = value as Partial<QuickViewDevelopment> | null;
  return (
    [body?.pullRequests, body?.repoDelivery, body?.deliveries, body?.mergeMembers].every(
      Array.isArray,
    ) && !!body?.fix
  );
}

/** `data` with its pull-request state as `next` has it — the SAME object when none moved. */
function withDevelopment(data: QuickViewData, next: QuickViewDevelopment): QuickViewData {
  const moved: QuickViewData = {
    ...data,
    pullRequests: next.pullRequests,
    repoDelivery: next.repoDelivery,
    deliveries: next.deliveries,
    mergeMembers: next.mergeMembers,
    fixReason: next.fix.fixReason,
    fixGate: next.fix.fixGate,
    // Both are absent rather than null when they do not apply, so each is named here:
    // a spread would leave the previous one standing.
    fixHeadKey: next.fix.fixHeadKey,
    fixing: next.fix.fixing,
  };
  return JSON.stringify(moved) === JSON.stringify(data) ? data : moved;
}

/**
 * Read the quick view of `peekKey`, and keep its pull-request rows current while it is
 * open. Answers `null` while the first read for THAT key is out — derived from render
 * (the held key is not the open one), never set in an effect — so a swap to another item
 * shows the skeleton rather than the previous item.
 */
export function useQuickViewRead(peekKey: string | null): QuickViewRead | null {
  const [result, setResult] = useState<QuickViewRead | null>(null);
  // A Visitor's quick view carries no pull request, so there is nothing to re-read.
  const isVisitor = useReaderRoutes().identifier !== null;

  useEffect(() => {
    if (!peekKey) return;
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/work-items/peek?key=${encodeURIComponent(peekKey)}`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          // 404 (stale / deleted / cross-workspace / forbidden — the no-leak
          // contract) and any other failure both land on the not-found panel;
          // the peek never crashes the host surface.
          setResult({ key: peekKey, status: 'notfound' });
          return;
        }
        const data = (await res.json()) as QuickViewData;
        setResult({ key: peekKey, status: 'ready', data });
      } catch {
        // An aborted fetch (the peek changed/closed mid-flight) is expected —
        // ignore it; a real network error falls back to the not-found panel.
        if (controller.signal.aborted) return;
        setResult({ key: peekKey, status: 'notfound' });
      }
    })();
    return () => controller.abort();
  }, [peekKey]);

  const showing = peekKey !== null && result?.key === peekKey ? result : null;
  const openId = showing?.status === 'ready' && !isVisitor ? showing.data.id : null;

  useEffect(() => {
    if (!openId) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: AbortController | null = null;

    const wait = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    // The next read is timed from the END of the last one, so a slow read is never
    // queued behind another. A hidden tab times none.
    const schedule = () => {
      wait();
      if (closed || document.visibilityState !== 'visible') return;
      timer = setTimeout(() => void read(), QUICK_VIEW_REREAD_MS);
    };
    const read = async () => {
      wait();
      if (inFlight) return;
      const controller = new AbortController();
      inFlight = controller;
      const stall = setTimeout(() => controller.abort(), QUICK_VIEW_REREAD_STALL_MS);
      try {
        const res = await fetch(`/api/work-items/${encodeURIComponent(openId)}/development`, {
          signal: controller.signal,
        });
        const next: unknown = res.ok ? await res.json() : null;
        if (closed || !isDevelopment(next)) return;
        setResult((prev) => {
          if (prev?.status !== 'ready' || prev.data.id !== openId) return prev;
          const data = withDevelopment(prev.data, next);
          return data === prev.data ? prev : { ...prev, data };
        });
      } catch {
        // A re-read that failed, or was abandoned, leaves the rows already shown: they
        // were true when read, and the next one is already on its way.
      } finally {
        clearTimeout(stall);
        inFlight = null;
        schedule();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void read();
      else wait();
    };

    schedule();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      closed = true;
      wait();
      inFlight?.abort();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [openId]);

  return showing;
}
