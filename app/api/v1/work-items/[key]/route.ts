import type { UpdateWorkItemInput } from '@/lib/dto/workItems';
import { NextResponse } from 'next/server';
import { withV1Route } from '@/lib/api/v1/route';
import { resolveWorkItemKey } from '@/lib/api/v1/workItems/resolveKey';
import {
  commentCountFor,
  decodeWorkItemETag,
  encodeWorkItemETag,
  parseV1Body,
  presentWorkItemDetail,
  updateWorkItemBodySchema,
} from '@/lib/api/v1/workItems/schema';
import { readChildDependencyEdges } from '@/lib/api/v1/workItems/childEdges';
import { commentsService } from '@/lib/services/commentsService';
import { presentReleaseChange } from '@/lib/releases/publicRelease';
import { workItemReleaseService } from '@/lib/services/workItemReleaseService';
import { workItemsService } from '@/lib/services/workItemsService';

// GET /api/v1/work-items/{key} (Story 11.2 · Subtask 11.2.2 — MOTIR-2040) — the
// single-item read, and the endpoint that PINS the work-item resource on the
// wire. Every sibling endpoint returns a shape declared in
// `lib/api/v1/workItems/schema.ts`.
//
// ⚠️ THE DYNAMIC SEGMENT IS `[key]`, and every sibling v1 route under
// `work-items` must use that SAME slug name. Next.js refuses to build when two
// sibling dynamic segments differ (`[key]` vs `[id]`), and it surfaces as a boot
// error rather than a type error — so it is invisible to `tsc` and fails late.
// 11.3's item-scoped routes inherit the name.
//
// 4-layer: resolve the key, call the service, present, return. No `db.*`, no
// `$transaction` — asserted over the whole tree by `tests/api/v1/story-gate.test.ts`.
//
// ── Why the ETag ────────────────────────────────────────────────────────────
// `PATCH` (11.2.6) accepts `If-Match` and passes it to `updateWorkItem`'s shipped
// `expectedUpdatedAt` precondition. THIS read is where a client gets the value it
// later sends back, so the validator is minted by the same module that parses it
// — a validator produced by one card and parsed by another is a contract, and it
// belongs with the resource.
// ⚠️ `acceptsRunToken` — a hosted run's own credential (MOTIR-6557) may call this,
// bound as `lib/hostedRuns/runTokenRoutes.ts` says; the service enforces it.
export const GET = withV1Route<{ key: string }>(
  { permission: 'project:browse', acceptsRunToken: true },
  async (ctx) => {
    const { projectId, identifier } = await resolveWorkItemKey(ctx.params.key, ctx.service);
    const detail = await workItemsService.getIssueDetail(projectId, identifier, ctx.service);

    // `commentCount` is deliberately NOT on `IssueDetailDto` (`lib/mcp/commentCounts.ts`
    // records why: widening that aggregate breaks every exact-`toEqual` route-shape
    // test that reads it back), so it is read here and handed to the presenter.
    const counts = await commentsService.getCommentCountsForItems([detail.item.id], ctx.service);

    ctx.responseHeaders.set('ETag', encodeWorkItemETag(detail.item.updatedAt));
    const childEdges = await readChildDependencyEdges(detail, ctx.service);
    const deliveries = await workItemsService.listDeliverySet(detail.item.id, ctx.service);
    const folderPath = await workItemsService.getFolderPath(detail.folderId, ctx.service);
    return NextResponse.json(
      presentWorkItemDetail(
        detail,
        commentCountFor(counts, detail.item.id),
        childEdges,
        deliveries,
        folderPath,
      ),
    );
  },
);

// PATCH /api/v1/work-items/{key} (Subtask 11.2.6 — MOTIR-2046) — the partial
// update, with OPTIONAL optimistic concurrency.
//
// ── `If-Match`, the HTTP-native form of a guard the service already has ──────
// `updateWorkItem` accepts `{ expectedUpdatedAt }` and raises `StaleWorkItemError`
// when the row moved underneath the caller. That is exposed as `If-Match` rather
// than as an invented body field, and the validator is DECODED with the same
// module's function that MINTED it on the read above — not re-derived here.
//
// ⚠️ OMITTING `If-Match` is LEGAL and means last-write-wins — unchanged from
// today's behaviour. This adds a guarantee a client can opt into; it does not
// make one mandatory. Two agents patching the same item is the epic's own stated
// normal, which is why the guard is exposed rather than left internal.
export const PATCH = withV1Route<{ key: string }>({ permission: 'work_item:edit' }, async (ctx) => {
  const body = await parseV1Body(ctx.req, updateWorkItemBodySchema);
  const { projectId, identifier } = await resolveWorkItemKey(ctx.params.key, ctx.service);
  const target = await workItemsService.getWorkItemByIdentifier(projectId, identifier, ctx.service);

  const ifMatch = ctx.req.headers.get('if-match');
  const expected = ifMatch ? decodeWorkItemETag(ifMatch).toISOString() : undefined;

  // `parentKey` → the internal parent id. `null` clears the parent; an absent
  // key leaves it alone — the distinction the request schema draws, carried
  // through rather than flattened.
  const parentPatch =
    body.parentKey === undefined
      ? {}
      : {
          parentId:
            body.parentKey === null
              ? null
              : (
                  await workItemsService.getWorkItemByIdentifier(
                    projectId,
                    body.parentKey.toUpperCase(),
                    ctx.service,
                  )
                ).id,
        };

  const patch: UpdateWorkItemInput = {
    ...pickSupplied(body, [
      'kind',
      'title',
      'descriptionMd',
      'explanationMd',
      // Metadata about the text fields above (MOTIR-8098): the service re-records
      // only the fields this PATCH edits, so a language alone changes nothing.
      'language',
      'languages',
      'priority',
      'type',
      'executor',
      'difficulty',
      'obsolescence',
      'obsolescenceNoteMd',
      'storyPoints',
      'estimateMinutes',
      'targetRepo',
      'targetRepos',
      'targetRepositories',
      'assigneeId',
      'dueDate',
    ]),
    ...parentPatch,
    // The sections input (MOTIR-9031): the service merges it over the stored body,
    // checks it for the item's kind × type after this PATCH, and renders it.
    ...(body.sections === undefined
      ? {}
      : { sections: body.sections as NonNullable<UpdateWorkItemInput['sections']> }),
    // `folderId` files the item (a string) or unfiles it (`null`); absent leaves
    // the placement alone. Beside `parentKey` the service raises
    // `PLACEMENT_CONFLICT` (422) before the row lock (MOTIR-5412).
    ...(body.folderId === undefined ? {} : { folderId: body.folderId }),
  };
  const guard = expected ? { expectedUpdatedAt: expected } : {};
  // `releaseVersion` is saved in the same save as the fields above, or nothing is
  // (MOTIR-13919). `confirmToDoKeys` without it changes nothing.
  const released =
    body.releaseVersion === undefined
      ? null
      : await workItemReleaseService.updateCard({
          workItemId: target.id,
          releaseVersion: body.releaseVersion,
          confirmToDoKeys: body.confirmToDoKeys ?? [],
          patch,
          ...guard,
          ctx: ctx.service,
        });
  if (!released) await workItemsService.updateWorkItem(target.id, patch, ctx.service, guard);

  const detail = await workItemsService.getIssueDetail(projectId, identifier, ctx.service);
  const counts = await commentsService.getCommentCountsForItems([detail.item.id], ctx.service);
  ctx.responseHeaders.set('ETag', encodeWorkItemETag(detail.item.updatedAt));
  const childEdges = await readChildDependencyEdges(detail, ctx.service);
  const deliveries = await workItemsService.listDeliverySet(detail.item.id, ctx.service);
  const folderPath = await workItemsService.getFolderPath(detail.folderId, ctx.service);
  return NextResponse.json({
    ...presentWorkItemDetail(
      detail,
      commentCountFor(counts, detail.item.id),
      childEdges,
      deliveries,
      folderPath,
    ),
    ...(released ? { releaseChange: presentReleaseChange(released.change) } : {}),
  });
});

/**
 * Copy only the keys the caller actually SUPPLIED.
 *
 * `exactOptionalPropertyTypes` makes `{ x: undefined }` and `{}` different
 * types, and the service distinguishes ABSENT (leave alone) from `null` (clear)
 * — so spreading the parsed body wholesale would turn every omitted field into
 * an explicit `undefined` and blur exactly the distinction the schema drew.
 */
function pickSupplied<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Partial<T> {
  const out: Partial<T> = {};
  for (const key of keys) {
    if (key in source && source[key] !== undefined) out[key] = source[key];
  }
  return out;
}
