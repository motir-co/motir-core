import type { Prisma } from '@/generated/prisma/client';
import { withSystemContext } from '@/lib/workspaces/context';
import { isWaitWithdrawn } from '@/lib/async/waitScope';
import type { GithubWebhookDeliveryDTO } from '@/lib/dto/github';
import { toGithubWebhookDeliveryDTO } from '@/lib/mappers/githubMappers';
import {
  dispatchSystemEvent,
  dispatchSystemEventInTransaction,
  prepareSystemEventInTransaction,
  type PreparedSystemEvent,
} from '@/lib/jobs/sendEvent';
import { GithubWebhookInboxSaturatedError } from '@/lib/github/errors';
import { transactionTimeoutHalf } from '@/lib/monitoring/transactionStall';
import {
  githubWebhookDeliveryRepository,
  type GithubWebhookDeliveryIdentity,
  type GithubWebhookDeliveryRef,
} from '@/lib/repositories/githubWebhookDeliveryRepository';
import {
  GITHUB_WEBHOOK_HANDLED_EVENTS,
  githubWebhookService,
  readInstallationId,
  type GithubWebhookResult,
} from './githubWebhookService';

// THE GITHUB WEBHOOK INBOX (Bug MOTIR-10425) — ACK FIRST, PROCESS AFTER.
//
// GitHub waits TEN SECONDS for a delivery's response headers, records anything
// slower as failed, and never redelivers on its own. The route used to run
// `githubWebhookService.handleEvent` before it answered, and the CI path runs
// behind a three-slot in-process gate (`changeRequestCiFeedback.ts`), so at the end
// of a workflow — the last job's `check_run completed`, the suite's `check_suite
// completed` and the other suites' deliveries all at once — a delivery could wait
// longer than ten seconds for a slot. The observed one was a suite's completion: its
// roll-up row stayed `pending`, the card stayed at Implemented and its CI comment
// read "87 of 88" until the reconcile tick re-read the host about eight minutes
// later.
//
// So the work and the answer are split, the shape every webhook consumer that cannot
// afford to lose a delivery takes (GitHub's own guidance: "respond within 10 seconds
// … process the payload asynchronously"):
//
//   1. `receive` — called by the route after the signature is verified. ONE
//      transaction: the insert of the delivery's GUID, event and body, and the job
//      enqueue beside it (Bug MOTIR-12375). Nothing in it waits on the CI gate or on
//      any other delivery, so the route answers in milliseconds whatever is queued
//      behind the gate.
//   2. `processDelivery` — called by the `system.github-webhook-delivery` job. It
//      runs `handleEvent` on the stored body exactly as the route used to, records
//      the answer, and RETHROWS a failure so the job runner retries it on its
//      backoff; once the job's budget is spent the run is dead-lettered and the row
//      stays `failed` with its error, visible in both places.
//   3. `sweep` — the backstop. A row still `received` minutes after it arrived is
//      one whose enqueue was lost (the process died between the insert and the
//      enqueue, or the enqueue failed); it is enqueued again, under the same key, so
//      a run that does exist is not doubled. It also prunes processed rows.
//
// ⚠️ A DELIVERY IS ITS GUID *AND* THE APP INSTALLATION IT WAS SENT FOR (Bug
// MOTIR-12589). Two of Motir's GitHub Apps are installed on `motir-co` and both
// subscribe to `push` — `motir-integration`, whose installation is the stored one,
// and `motir-studio`, which MOTIR-12527 subscribed so that Motir-hosted repositories
// are indexed. GitHub sends each App its own copy of one push under ONE
// `X-GitHub-Delivery` GUID. Keyed on the GUID alone, the inbox kept whichever copy
// arrived first: when it was `motir-studio`'s, `handlePush` answered
// `unknown_installation`, the stored App's copy was discarded as a duplicate, and the
// merge never reached the code graph — which went on reading as current, because the
// default-branch head it is compared with was never moved either. So each App's copy
// is stored and processed on its own: the identity is the GUID plus the signed body's
// `installation.id`, and every layer below keys on that pair. The installation is
// read from the BODY, not from the `X-GitHub-Hook-Installation-Target-ID` header: the
// body is what the signature covers, and its installation is the one every handler
// resolves (the header names the App, not the installation).
//
// ⚠️ IDEMPOTENT PER DELIVERY, at two layers. The job is keyed on
// `<deliveryId>:<installationId>:<generation>` (just `<deliveryId>:<generation>` for
// a row with no installation, the key such rows were always enqueued under), so one
// delivery has one run however often it is enqueued; and `startAttempt` only lets a
// run work a row still owed work at its own generation. A GitHub redelivery of a delivery already in hand changes nothing; one
// of a FAILED delivery re-arms it under a new generation, which is what a person
// pressing "Redeliver" wants. The handlers below `handleEvent` were already written
// to converge under GitHub's redeliveries (the CI path's upserts, the status sync's
// `noop` on a card already where it would go, the merge-queue exit's delivery-id
// ledger), and a second run of one delivery is exactly that case.

/** How long a `received` row may wait before the sweep assumes its enqueue was lost.
 *  Well past the time an enqueued run takes to start on a live worker (a NOTIFY
 *  wakes it), so the sweep re-enqueues only what nothing else will run. */
export const GITHUB_WEBHOOK_INBOX_STALE_MS = 2 * 60_000;
/** How long a processed row is kept, for diagnosis — its body is already gone. */
export const GITHUB_WEBHOOK_INBOX_PROCESSED_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** How long a failed row is kept — the job ledger's own retention, so the dead
 *  letter and the delivery it is about expire together. */
export const GITHUB_WEBHOOK_INBOX_FAILED_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** The most rows one sweep re-enqueues; the rest wait for the next tick. */
export const GITHUB_WEBHOOK_INBOX_SWEEP_BATCH = 200;

// ⚠️ ONE DELIVERY, ONE POOLED CONNECTION HOLD (Bug MOTIR-12375). `receive` used to
// save the row in one `withSystemContext` transaction and then enqueue through
// `dispatchSystemEvent`, which opens three more (the event, the run, the NOTIFY).
// On 2026-11-28 one CI run released 73 matrix jobs in a second and GitHub sent ~300
// deliveries in 14 s at the ONE web task, whose pool is pg's default 10: waiters
// passed Prisma's 2 s `maxWait`, and every delivery whose INSERT transaction could
// not start was answered 500 and stored nowhere — 56 of them, a merge's
// `pull_request.closed` among them. GitHub does not resend those.
//
// So the save is one transaction holding one connection: the row, and the run
// that processes it, written together — the transactional-outbox shape. Its
// enqueue writes sit under a savepoint (`dispatchSystemEventInTransaction`), so a
// failed enqueue still commits the row, logged, for the sweep — the contract the
// two-transaction form had.
//
// ⚠️ AND ITS WAIT IS SIZED AGAINST GITHUB'S TEN SECONDS. GitHub stops waiting for
// the response headers after 10 s. A transaction that cannot START is retried once
// (`retryOnceBeforeBody`), so the save waits at most twice
// {@link GITHUB_WEBHOOK_RECEIVE_MAX_WAIT_MS} for a connection — 8 s, leaving room
// for the body read and the commit. When even that is not enough the route answers
// 503 (`GithubWebhookInboxSaturatedError`), not 500: the server is unavailable for
// a moment, and the log line names the delivery to redeliver.

/** How long one attempt at the save waits for a pooled connection. Prisma's own
 *  default is 2 s; doubled by the one pre-body retry this is 8 s, under GitHub's 10. */
export const GITHUB_WEBHOOK_RECEIVE_MAX_WAIT_MS = 4_000;
/** The save's budget once it holds a connection — Prisma's default, stated. */
export const GITHUB_WEBHOOK_RECEIVE_TIMEOUT_MS = 5_000;

/** What the route does with one verified delivery. */
export type GithubWebhookReceipt =
  /** Not an event Motir acts on, or not a JSON object: answered as `handleEvent`
   *  always answered it, and nothing is stored. */
  | { kind: 'ignored'; result: GithubWebhookResult }
  /** A handled event with no `X-GitHub-Delivery` GUID — nothing to key the
   *  processing on. GitHub always sends one. */
  | { kind: 'missing_delivery_id' }
  /** Stored; a run is owed and was enqueued (or will be, by the sweep). */
  | { kind: 'accepted'; deliveryId: string }
  /** A copy of a delivery already in hand (received or processed) — the same GUID
   *  for the same installation: nothing new. */
  | { kind: 'duplicate'; deliveryId: string }
  /** A copy of a FAILED delivery: re-armed under a new generation, a run enqueued. */
  | { kind: 'rearmed'; deliveryId: string };

/** What one processing run did — the job's step result. The full answer is on the
 *  row (`result`), so this stays small and stable. */
export type GithubWebhookProcessOutcome =
  | { outcome: 'processed'; event: string }
  /** Nothing to do: the row is gone, processed, or owned by a newer generation. */
  | { outcome: 'skipped'; reason: 'missing' | 'already_processed' | 'superseded' };

export interface GithubWebhookInboxSweepSummary {
  reenqueued: number;
  prunedProcessed: number;
  prunedFailed: number;
}

/** A plain JSON object — the only body shape any handler reads. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The job's idempotency key for one inbox row. A row with no installation keeps the
 * `<deliveryId>:<generation>` shape every row had before the installation joined the
 * identity, so a run enqueued under it is never doubled by the sweep re-enqueueing
 * the same row.
 */
export function githubWebhookDeliveryIdempotencyKey(ref: GithubWebhookDeliveryRef): string {
  return ref.installationId === ''
    ? `${ref.deliveryId}:${ref.generation}`
    : `${ref.deliveryId}:${ref.installationId}:${ref.generation}`;
}

/** The job's payload for one inbox row, idempotency key included. */
function deliveryEvent(ref: GithubWebhookDeliveryRef) {
  return {
    deliveryId: ref.deliveryId,
    installationId: ref.installationId,
    generation: ref.generation,
    idempotencyKey: githubWebhookDeliveryIdempotencyKey(ref),
    workspaceId: null,
  } as const;
}

/**
 * Enqueue the run for one inbox row. A failure is LOGGED, never thrown: the row is
 * committed, so the delivery is not lost — the sweep enqueues it — and the route
 * must still answer 2xx, because a non-2xx would only make GitHub record a failure
 * for a delivery Motir is holding.
 */
async function enqueue(ref: GithubWebhookDeliveryRef): Promise<boolean> {
  try {
    await dispatchSystemEvent('system.github-webhook-delivery', deliveryEvent(ref));
    return true;
  } catch (err) {
    console.error('[githubWebhookInbox] enqueue failed; the inbox sweep will retry it', {
      deliveryId: ref.deliveryId,
      installationId: ref.installationId,
      generation: ref.generation,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Resolve the delivery job's subscribers before the save opens its transaction —
 * a manifest load must not hold a connection. A failure is logged and answered
 * `null`: the row is still saved, and the sweep enqueues it.
 */
async function prepareDeliveryEnqueue(): Promise<PreparedSystemEvent<'system.github-webhook-delivery'> | null> {
  try {
    return await prepareSystemEventInTransaction('system.github-webhook-delivery');
  } catch (err) {
    console.error('[githubWebhookInbox] enqueue failed; the inbox sweep will retry it', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Enqueue the run for one inbox row INSIDE the save's transaction. A failure is
 * LOGGED, never thrown — the savepoint has already rolled the enqueue back, so the
 * row still commits and the sweep enqueues it, and the route answers 2xx.
 */
async function enqueueInTransaction(
  tx: Prisma.TransactionClient,
  prepared: PreparedSystemEvent<'system.github-webhook-delivery'> | null,
  ref: GithubWebhookDeliveryRef,
): Promise<void> {
  if (!prepared) return;
  try {
    await dispatchSystemEventInTransaction(tx, prepared, deliveryEvent(ref));
  } catch (err) {
    console.error('[githubWebhookInbox] enqueue failed; the inbox sweep will retry it', {
      deliveryId: ref.deliveryId,
      installationId: ref.installationId,
      generation: ref.generation,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export const githubWebhookInboxService = {
  /**
   * Persist one verified delivery and enqueue its processing, in ONE transaction
   * on one pooled connection. The route calls this and nothing else on the happy
   * path; it never runs a handler. Throws {@link GithubWebhookInboxSaturatedError}
   * when no connection could be had in time — nothing was stored.
   */
  async receive(input: {
    event: string;
    payload: unknown;
    deliveryId: string | null;
  }): Promise<GithubWebhookReceipt> {
    const { event, payload, deliveryId } = input;
    if (!GITHUB_WEBHOOK_HANDLED_EVENTS.has(event)) {
      return { kind: 'ignored', result: { event: 'ignored', reason: `unhandled_event:${event}` } };
    }
    if (!isJsonObject(payload)) {
      return { kind: 'ignored', result: { event: 'ignored', reason: 'malformed_body' } };
    }
    if (!deliveryId) return { kind: 'missing_delivery_id' };

    const body = payload as Prisma.InputJsonValue;
    // The App installation this copy was sent for — the other half of its identity.
    const installationId = readInstallationId(payload) ?? '';
    const prepared = await prepareDeliveryEnqueue();
    let kind: 'accepted' | 'rearmed' | 'duplicate';
    try {
      kind = await withSystemContext(
        async (tx) => {
          const stored = await saveDelivery(tx, {
            deliveryId,
            installationId,
            event,
            payload: body,
          });
          if (stored.kind !== 'duplicate') {
            await enqueueInTransaction(tx, prepared, {
              deliveryId,
              installationId,
              generation: stored.generation,
            });
          }
          return stored.kind;
        },
        { maxWait: GITHUB_WEBHOOK_RECEIVE_MAX_WAIT_MS, timeout: GITHUB_WEBHOOK_RECEIVE_TIMEOUT_MS },
      );
    } catch (err) {
      // Prisma could not start (or finish) the save in time: nothing committed.
      if (transactionTimeoutHalf(err) !== null)
        throw new GithubWebhookInboxSaturatedError({ cause: err });
      throw err;
    }
    return { kind, deliveryId };
  },

  /**
   * Process one stored delivery — the job's body. Runs `handleEvent` on the stored
   * body, records its answer and clears the body; a throw is recorded on the row and
   * RETHROWN, so the job runner retries the run. A run WITHDRAWN while it waited on
   * the CI gate (a drain released it, MOTIR-10462) is rethrown unrecorded: it did no
   * work, and the row is still `received` for the next claimant.
   */
  async processDelivery(
    ref: GithubWebhookDeliveryRef,
    now: () => Date = () => new Date(),
  ): Promise<GithubWebhookProcessOutcome> {
    const row = await withSystemContext((tx) =>
      githubWebhookDeliveryRepository.startAttempt(ref, tx),
    );
    if (!row) return { outcome: 'skipped', reason: await whyNothingToDo(ref) };

    let result: GithubWebhookResult;
    try {
      result = await githubWebhookService.handleEvent(row.event, row.payload, row.deliveryId);
    } catch (err) {
      // RELEASED WHILE IT WAITED ON THE CI GATE (MOTIR-10462): the worker's drain
      // gave this run's claim back before the gate admitted it, so nothing was
      // handled and the row still owes its work to the next claimant. Recording a
      // failure would be false, and the row must stay as it was.
      if (isWaitWithdrawn(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      await withSystemContext((tx) =>
        githubWebhookDeliveryRepository.markFailed(row.id, message.slice(0, 2000), tx),
      );
      throw err;
    }

    await withSystemContext((tx) =>
      githubWebhookDeliveryRepository.markProcessed(
        row.id,
        result as unknown as Prisma.InputJsonValue,
        now(),
        tx,
      ),
    );
    return { outcome: 'processed', event: row.event };
  },

  /**
   * The inbox backstop — the `system.github-webhook-inbox-sweep` tick. Re-enqueues
   * every row still `received` past {@link GITHUB_WEBHOOK_INBOX_STALE_MS} (under its
   * own key, so an existing run is not doubled) and prunes rows past their retention.
   */
  async sweep(now: Date = new Date()): Promise<GithubWebhookInboxSweepSummary> {
    const stale = await withSystemContext((tx) =>
      githubWebhookDeliveryRepository.listReceivedBefore(
        new Date(now.getTime() - GITHUB_WEBHOOK_INBOX_STALE_MS),
        GITHUB_WEBHOOK_INBOX_SWEEP_BATCH,
        tx,
      ),
    );
    let reenqueued = 0;
    for (const ref of stale) {
      if (await enqueue(ref)) reenqueued += 1;
    }

    const { prunedProcessed, prunedFailed } = await withSystemContext(async (tx) => ({
      prunedProcessed: await githubWebhookDeliveryRepository.deleteInStateBefore(
        'processed',
        new Date(now.getTime() - GITHUB_WEBHOOK_INBOX_PROCESSED_RETENTION_MS),
        tx,
      ),
      prunedFailed: await githubWebhookDeliveryRepository.deleteInStateBefore(
        'failed',
        new Date(now.getTime() - GITHUB_WEBHOOK_INBOX_FAILED_RETENTION_MS),
        tx,
      ),
    }));
    return { reenqueued, prunedProcessed, prunedFailed };
  },

  /**
   * Where one delivery stands — for an operator, or a test waiting on its outcome.
   * With `installationId`, that App installation's copy of the GUID; without it, the
   * copy that arrived FIRST (each DTO names its installation, and
   * {@link findDeliveries} lists them all).
   */
  async findDelivery(
    deliveryId: string,
    installationId?: string,
  ): Promise<GithubWebhookDeliveryDTO | null> {
    if (installationId === undefined) {
      return (await this.findDeliveries(deliveryId))[0] ?? null;
    }
    const row = await withSystemContext((tx) =>
      githubWebhookDeliveryRepository.findByIdentity({ deliveryId, installationId }, tx),
    );
    return row ? toGithubWebhookDeliveryDTO(row) : null;
  },

  /** Every App's copy of one GUID, in the order they arrived. */
  async findDeliveries(deliveryId: string): Promise<GithubWebhookDeliveryDTO[]> {
    const rows = await withSystemContext((tx) =>
      githubWebhookDeliveryRepository.listByDeliveryId(deliveryId, tx),
    );
    return rows.map(toGithubWebhookDeliveryDTO);
  },
};

/** Insert the delivery, or re-arm a failed copy of it — inside the save's transaction. */
async function saveDelivery(
  tx: Prisma.TransactionClient,
  data: GithubWebhookDeliveryIdentity & { event: string; payload: Prisma.InputJsonValue },
): Promise<
  { kind: 'accepted' | 'rearmed'; generation: number } | { kind: 'duplicate'; generation: null }
> {
  if (await githubWebhookDeliveryRepository.insertIfAbsent(data, tx)) {
    return { kind: 'accepted', generation: 0 };
  }
  const rearmed = await githubWebhookDeliveryRepository.rearmFailed(
    { deliveryId: data.deliveryId, installationId: data.installationId },
    data.payload,
    tx,
  );
  if (rearmed) return { kind: 'rearmed', generation: rearmed.generation };
  return { kind: 'duplicate', generation: null };
}

/** Why a run found nothing to do — read after `startAttempt` matched no row. */
async function whyNothingToDo(
  ref: GithubWebhookDeliveryRef,
): Promise<'missing' | 'already_processed' | 'superseded'> {
  const row = await withSystemContext((tx) =>
    githubWebhookDeliveryRepository.findByIdentity(ref, tx),
  );
  if (!row) return 'missing';
  if (row.generation !== ref.generation) return 'superseded';
  return 'already_processed';
}
