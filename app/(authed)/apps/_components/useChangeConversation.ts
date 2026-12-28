'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DirectChangeSendDto,
  DirectChangeSettleDto,
  DirectChangeStartedDto,
  DirectChangeThreadReadDto,
  DirectChangeTurnDto,
} from '@/lib/dto/directChangeThread';
import { STALL_MS } from '@/lib/hooks/useGeneratingPlanPoll';
import { POLL_MS } from '@/lib/live/sources/planPollSource';

// THE CHANGE CONVERSATION'S CLIENT STATE (Story MOTIR-9816 · MOTIR-13584). The thread is
// READ from the server and never cached: on mount, and while the newest turn is the
// person's, on the build page's poll cadence. The READ POLICY is `useGenerationProgress`'s:
// one read in flight, a read still out after STALL_MS abandoned, an answer older than the
// last one applied dropped, the last thread kept through a failed tick.
//
// ⚠️ A REPLY IS LANDED BY ASKING. motir-ai answers a turn in a job; the settle route is what
// appends Motir's turn to the thread. So for a person who may send, the poll IS the settle
// call, which answers the thread as it stands. A reader who may not send polls the plain
// read, because the settle needs `app:deploy`.

const ROUTE = '/api/apps/change';

/** How long a reader's page keeps asking for a reply nobody may be landing. */
export const READER_WAIT_MS = 10 * 60_000;

/** A refusal the conversation says in its own words. */
export type ChangeRefusal = 'no_credit' | 'budget' | 'running';

/** The call a person may make again, kept as what it was and not as a closure over it. */
type Retry =
  | { call: 'send'; text: string }
  | { call: 'rerun'; turnId: string }
  | { call: 'confirm'; summaryTurnId: string };

export interface ChangeNotice {
  kind: ChangeRefusal | 'failed';
  /** The same call again; only a call that did not go through has one. */
  retry: Retry | null;
}

type Problem = ChangeRefusal | 'read_only' | 'expired' | 'moved' | 'failed';

interface RefusalBody {
  code?: string;
  runningChange?: DirectChangeThreadReadDto['runningChange'];
}

class ChangeCallError extends Error {
  constructor(
    readonly problem: Problem,
    readonly body: RefusalBody = {},
  ) {
    super(`The change conversation call ended: ${problem}`);
  }
}

function problemOf(status: number, code: string | undefined): Problem {
  if (status === 403) return 'read_only';
  if (status === 402) return code === 'budget_exhausted' ? 'budget' : 'no_credit';
  if (code === 'direct_change_already_running' || code === 'change_already_running') {
    return 'running';
  }
  if (code === 'direct_change_app_expired' || code === 'change_app_expired') return 'expired';
  if (code === 'change_summary_not_current') return 'moved';
  return 'failed';
}

async function call<T>(url: string, signal: AbortSignal, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    cache: 'no-store',
    signal,
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
  });
  if (res.ok) return (await res.json()) as T;
  const refusal = (await res.json().catch(() => ({}))) as RefusalBody;
  throw new ChangeCallError(problemOf(res.status, refusal.code), refusal);
}

const readUrl = (projectId: string) => `${ROUTE}?projectId=${encodeURIComponent(projectId)}`;

/** The thread with one turn appended, or put in the place of the turn it re-ran. */
function withTurn(
  view: DirectChangeThreadReadDto,
  turn: DirectChangeTurnDto,
): DirectChangeThreadReadDto {
  const kept = view.thread.turns.filter((t) => t.id !== turn.id);
  const turns = [...kept, turn].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
  return { ...view, thread: { ...view.thread, turns }, confirmableSummaryTurnId: null };
}

export interface ChangeConversationState {
  /** `ready` is the only state that may draw the thread, the empty one included. */
  status: 'loading' | 'error' | 'ready';
  turns: DirectChangeTurnDto[];
  runningChange: DirectChangeThreadReadDto['runningChange'];
  /** The server's word on whether this person may send; false until it is read. */
  canSend: boolean;
  /** The app expired, or is being taken down: nothing can be asked of it. */
  appExpired: boolean;
  confirmableSummaryTurnId: string | null;
  /** The newest turn is the person's and Motir's reply has not landed. */
  awaitingReply: boolean;
  sending: boolean;
  confirming: boolean;
  /** A read asked for by the person is out. */
  reloading: boolean;
  notice: ChangeNotice | null;
  /** Make the notice's call again. Does nothing when it names none. */
  retry: () => void;
  /** Resolves true when the turn was sent, so the caller may clear its draft. */
  send: (text: string) => Promise<boolean>;
  confirm: (summaryTurnId: string) => void;
  reload: () => void;
}

export function useChangeConversation(projectId: string): ChangeConversationState {
  const [view, setView] = useState<DirectChangeThreadReadDto | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [acting, setActing] = useState<'send' | 'confirm' | null>(null);
  const [notice, setNotice] = useState<ChangeNotice | null>(null);
  /** The person turn whose reply is known not to be coming. */
  const [unansweredTurnId, setUnansweredTurnId] = useState<string | null>(null);

  // One counter orders every answer that carries a thread, whichever call asked.
  const order = useRef({ issued: 0, applied: 0 });
  const actingRef = useRef(false);
  const unmount = useRef(new AbortController());
  useEffect(() => {
    const ctrl = new AbortController();
    unmount.current = ctrl;
    return () => ctrl.abort();
  }, []);

  /** Apply a thread unless a newer answer already was. */
  const apply = useCallback((seq: number, next: DirectChangeThreadReadDto): boolean => {
    if (seq <= order.current.applied) return false;
    order.current.applied = seq;
    setView(next);
    setReadFailed(false);
    return true;
  }, []);

  const read = useCallback(
    (signal: AbortSignal): Promise<void> => {
      const seq = ++order.current.issued;
      return call<DirectChangeThreadReadDto>(readUrl(projectId), signal).then(
        (next) => void apply(seq, next),
        // A failed read with a thread on screen keeps the thread; with none, it is the error.
        () => {
          if (!signal.aborted) setReadFailed(true);
        },
      );
    },
    [apply, projectId],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    void read(ctrl.signal);
    return () => ctrl.abort();
  }, [read]);

  const turns = view?.thread.turns ?? [];
  const newest = turns.at(-1) ?? null;
  const canSend = view?.canSend ?? false;
  const pending = newest?.role === 'user' ? newest : null;
  const awaitingReply = pending !== null && acting !== 'send' && unansweredTurnId !== pending.id;

  const pendingId = pending?.id ?? null;
  const pendingJobId = pending?.jobId ?? null;
  const pendingSince = pending ? Date.parse(pending.createdAt) : 0;

  /** Say how a call ended. A refusal that names what is true now also corrects the view. */
  const fail = useCallback(
    (error: unknown, retry: Retry | null): void => {
      if (unmount.current.signal.aborted) return;
      const problem = error instanceof ChangeCallError ? error.problem : 'failed';
      const running = error instanceof ChangeCallError ? error.body.runningChange : undefined;
      if (problem === 'read_only') {
        setView((v) => (v ? { ...v, canSend: false, confirmableSummaryTurnId: null } : v));
        return;
      }
      if (problem === 'expired') {
        setView((v) =>
          v ? { ...v, canSend: false, appExpired: true, confirmableSummaryTurnId: null } : v,
        );
        return;
      }
      if (problem === 'moved') {
        setView((v) => (v ? { ...v, confirmableSummaryTurnId: null } : v));
        void read(unmount.current.signal);
        return;
      }
      if (problem === 'running' && running) {
        setView((v) => (v ? { ...v, runningChange: running, confirmableSummaryTurnId: null } : v));
      }
      setNotice({ kind: problem, retry: problem === 'failed' ? retry : null });
    },
    [read],
  );

  // Asking again for a reply that did not come. Declared before the poll, which offers it.
  const rerun = useCallback(
    (turnId: string) => {
      if (actingRef.current) return;
      actingRef.current = true;
      setActing('send');
      setNotice(null);
      const seq = ++order.current.issued;
      call<DirectChangeSendDto>(ROUTE, unmount.current.signal, { projectId, turnId })
        .then(({ turn }) => {
          order.current.applied = Math.max(order.current.applied, seq);
          setUnansweredTurnId(null);
          setView((current) => (current ? withTurn(current, turn) : current));
        })
        .catch((error: unknown) => fail(error, { call: 'rerun', turnId }))
        .finally(() => {
          actingRef.current = false;
          setActing(null);
        });
    },
    [projectId, fail],
  );

  useEffect(() => {
    if (!awaitingReply || pendingId === null) return;
    let stopped = false;
    let out: { ctrl: AbortController; since: number } | null = null;

    // Ending the wait changes the state this effect hangs on, so its cleanup stops the poll.
    const giveUp = () => {
      stopped = true;
      setUnansweredTurnId(pendingId);
      if (canSend) setNotice({ kind: 'failed', retry: { call: 'rerun', turnId: pendingId } });
    };
    const tick = () => {
      if (stopped) return;
      const waited = Date.now() - pendingSince;
      // A turn that never got its job was cut off mid-send; a reader stops asking in time.
      if (canSend ? pendingJobId === null && waited > STALL_MS : waited > READER_WAIT_MS) {
        return giveUp();
      }
      if (out) {
        if (Date.now() - out.since < STALL_MS) return;
        out.ctrl.abort();
      }
      const mine = { ctrl: new AbortController(), since: Date.now() };
      out = mine;
      const done = () => {
        if (out === mine) out = null;
      };
      if (!canSend || pendingJobId === null) {
        void read(mine.ctrl.signal).finally(done);
        return;
      }
      const seq = ++order.current.issued;
      call<DirectChangeSettleDto>(`${ROUTE}/settle`, mine.ctrl.signal, {
        projectId,
        jobId: pendingJobId,
      })
        .then(({ outcome, ...thread }) => {
          if (stopped || !apply(seq, thread)) return;
          if (outcome === 'failed' || outcome === 'unknown_job') giveUp();
        })
        .catch((error: unknown) => {
          // A tick that did not go through keeps the thread; only a lost permission is said.
          if (!stopped && error instanceof ChangeCallError && error.problem === 'read_only') {
            fail(error, null);
          }
        })
        .finally(done);
    };

    const timer = setInterval(tick, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
      out?.ctrl.abort();
    };
  }, [
    awaitingReply,
    pendingId,
    pendingJobId,
    pendingSince,
    canSend,
    projectId,
    apply,
    read,
    rerun,
    fail,
  ]);

  const send = useCallback(
    async (text: string): Promise<boolean> => {
      if (actingRef.current) return false;
      actingRef.current = true;
      setActing('send');
      setNotice(null);
      const seq = ++order.current.issued;
      try {
        const { turn } = await call<DirectChangeSendDto>(ROUTE, unmount.current.signal, {
          projectId,
          text,
        });
        // Any read that left before this send answers an older thread.
        order.current.applied = Math.max(order.current.applied, seq);
        setUnansweredTurnId(null);
        setView((current) => (current ? withTurn(current, turn) : current));
        return true;
      } catch (error) {
        fail(error, { call: 'send', text });
        return false;
      } finally {
        actingRef.current = false;
        setActing(null);
      }
    },
    [projectId, fail],
  );

  const confirm = useCallback(
    (summaryTurnId: string) => {
      if (actingRef.current) return;
      actingRef.current = true;
      setActing('confirm');
      setNotice(null);
      const seq = ++order.current.issued;
      call<DirectChangeStartedDto>(`${ROUTE}/confirm`, unmount.current.signal, {
        projectId,
        summaryTurnId,
      })
        .then((started) => {
          order.current.applied = Math.max(order.current.applied, seq);
          // The answer names the change and its job, so the page says so before it re-reads.
          setView((v) => {
            const summary = v?.thread.turns.find((t) => t.id === summaryTurnId);
            if (!v || !summary) return v;
            return {
              ...v,
              confirmableSummaryTurnId: null,
              runningChange: { ...started, jobStatus: 'queued', changeText: summary.text },
            };
          });
          void read(unmount.current.signal);
        })
        .catch((error: unknown) => fail(error, { call: 'confirm', summaryTurnId }))
        .finally(() => {
          actingRef.current = false;
          setActing(null);
        });
    },
    [projectId, read, fail],
  );

  const again = notice?.retry ?? null;
  const retry = useCallback(() => {
    if (again?.call === 'send') void send(again.text);
    if (again?.call === 'rerun') rerun(again.turnId);
    if (again?.call === 'confirm') confirm(again.summaryTurnId);
  }, [again, send, rerun, confirm]);

  const reload = useCallback(() => {
    setReloading(true);
    void read(unmount.current.signal).finally(() => setReloading(false));
  }, [read]);

  return {
    status: view ? 'ready' : readFailed ? 'error' : 'loading',
    turns,
    runningChange: view?.runningChange ?? null,
    canSend,
    appExpired: view?.appExpired ?? false,
    confirmableSummaryTurnId: view?.confirmableSummaryTurnId ?? null,
    awaitingReply,
    sending: acting === 'send',
    confirming: acting === 'confirm',
    reloading,
    notice,
    retry,
    send,
    confirm,
    reload,
  };
}
