import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { importRepository } from '@/lib/repositories/importRepository';
import { importedIssueRepository } from '@/lib/repositories/importedIssueRepository';
import { commentsService } from '@/lib/services/commentsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { importEngineService } from '@/lib/import/engine/importEngineService';
import type { ImportRunProgress } from '@/lib/import/engine/importPersistService';
import {
  IMPORT_RUN_HEARTBEAT_MS,
  IMPORT_RUN_LEASE_MS,
  IMPORT_RUN_PROGRESS_MS,
} from '@/lib/import/engine/importRunLease';
import { ImportAlreadyRunningError } from '@/lib/import/errors';
import type { ImportEngineDeps } from '@/lib/import/engine/importEngineService';
import type { ImportMapping, ImportResolveContext } from '@/lib/import/engine/types';
import type {
  IssueSourceConnector,
  SourceIssue,
  SourceIssueError,
  SourceIssuePage,
} from '@/lib/import/connectors/types';
import { UnknownStatusError, IllegalTransitionError } from '@/lib/workItems/errors';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { makeWorkItemFixture, createTestWorkItem } from '../fixtures';
import type { WorkItemFixture } from '../fixtures/workItemFixtures';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { claimAndRunImport, claimImport, runImportPass } from '../helpers/importRun';

// Engine-level tests for the Story-7.16 PERSIST slice (MOTIR-941): the
// write-enabled importer engine + the `setImportedStatus` extension. Real
// Postgres (no mocks), per CLAUDE.md — the source CONNECTOR is the only fake
// (an injected in-memory page); every write goes through the real
// `workItemsService` + Postgres, so these prove the AC end-to-end: sole write
// path, idempotent re-run (no dupe), the same engine as preview, the parent
// 2nd pass + matrix, batched per-issue partial failure, and reaching a
// done-category status.

async function truncateAll(): Promise<void> {
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "work_item" RESTART IDENTITY CASCADE');
  await truncateAuthTables();
}

beforeEach(truncateAll);
afterEach(() => vi.restoreAllMocks());
afterAll(() => db.$disconnect());

// ── fixtures ────────────────────────────────────────────────────────────────

function makeSourceIssue(overrides: Partial<SourceIssue> = {}): SourceIssue {
  return {
    externalId: 'EXT-1',
    title: 'A source issue',
    descriptionMd: null,
    type: null,
    status: null,
    priority: null,
    assigneeEmail: null,
    assigneeName: null,
    reporterEmail: null,
    reporterName: null,
    labels: [],
    comments: [],
    attachments: [],
    parentExternalId: null,
    links: [],
    createdAt: null,
    closedAt: null,
    ...overrides,
  };
}

/** A minimal connector that yields the given issues as ONE page (runImport only
 *  uses `.source` + `.listIssues`). */
function fakeConnector(
  source: IssueSourceConnector['source'],
  issues: SourceIssue[],
  errors: SourceIssueError[] = [],
): IssueSourceConnector {
  return {
    source,
    async connect() {
      return { source, sourceRef: 'FAKE', issueCount: issues.length };
    },
    async discoverFields() {
      return { types: [], statuses: [], priorities: [], labels: [] };
    },
    async listIssues(): Promise<SourceIssuePage> {
      return { issues, nextCursor: null, errors };
    },
  };
}

/** One issue, then a source that answers the second page with a 502. */
function failingOnPage2(beforeFailing?: () => Promise<void>): IssueSourceConnector {
  return {
    ...fakeConnector('jira', []),
    async listIssues(cursor: string | null): Promise<SourceIssuePage> {
      if (cursor === null) {
        const issues = [makeSourceIssue({ externalId: 'ACME-1' })];
        return { issues, nextCursor: 'page-2', errors: [] };
      }
      await beforeFailing?.();
      throw new Error('502');
    },
  };
}

function readImport(importId: string) {
  return adminDb.import.findUniqueOrThrow({ where: { id: importId } });
}

async function makeDraftImport(fx: WorkItemFixture, source = 'jira' as const): Promise<string> {
  const row = await adminDb.$transaction((tx) =>
    importRepository.create(
      { workspaceId: fx.workspaceId, projectId: fx.projectId, source, createdById: fx.ownerId },
      tx,
    ),
  );
  return row.id;
}

async function resolveCtx(fx: WorkItemFixture): Promise<ImportResolveContext> {
  return importEngineService.buildResolveContext(fx.projectId, fx.workspaceId, fx.ownerId);
}

async function drain(gen: AsyncGenerator<ImportRunProgress>): Promise<ImportRunProgress[]> {
  const out: ImportRunProgress[] = [];
  for await (const p of gen) out.push(p);
  return out;
}

function summaryOf(events: ImportRunProgress[]) {
  const s = events.find((e) => e.type === 'summary');
  if (!s || s.type !== 'summary') throw new Error('no summary event');
  return s;
}

const MAPPING: ImportMapping = {
  defaultKind: 'task',
  typeToKind: { story: 'story', subtask: 'subtask', bug: 'bug' },
  statusToKey: { done: 'done', 'in progress': 'in_progress', todo: 'todo' },
};

// ── the persist engine ──────────────────────────────────────────────────────

describe('importPersistService.runImport', () => {
  it('CREATEs each issue through workItemsService, records the map + counts, and applies a done-category status', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const connector = fakeConnector('jira', [
      makeSourceIssue({
        externalId: 'ACME-1',
        title: 'Open task',
        status: 'todo',
        labels: ['imported', 'ux'],
      }),
      makeSourceIssue({ externalId: 'ACME-2', title: 'Closed bug', type: 'bug', status: 'done' }),
    ]);

    const events = await drain(
      claimAndRunImport({
        importId,
        connector,
        mapping: MAPPING,
        ctx: await resolveCtx(fx),
      }),
    );

    const summary = summaryOf(events);
    expect(summary.counts).toEqual({ created: 2, updated: 0, skipped: 0, failed: 0 });
    expect(summary.status).toBe('succeeded');

    // Both items exist — through the real service (so tenant + validation ran).
    const items = await adminDb.workItem.findMany({
      where: { projectId: fx.projectId },
      orderBy: { key: 'asc' },
    });
    expect(items).toHaveLength(2);
    const closed = items.find((w) => w.title === 'Closed bug')!;
    expect(closed.kind).toBe('bug');
    // The mapped done-category status was reached DIRECTLY (no legal edge from todo).
    expect(closed.status).toBe('done');

    // The idempotency map has a row per issue.
    const map1 = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(fx.projectId, 'jira', 'ACME-1', tx),
    );
    const map2 = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(fx.projectId, 'jira', 'ACME-2', tx),
    );
    expect(map1?.workItemId).toBeTruthy();
    expect(map2?.sourceHash).toBeTruthy();

    // The Import row carries the final counts + status.
    const imp = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importRepository.findById(importId, tx),
    );
    expect(imp?.status).toBe('succeeded');
    expect(imp?.createdCount).toBe(2);

    // Labels were applied via the sibling service.
    const labels = await adminDb.label.findMany({ where: { workspaceId: fx.workspaceId } });
    expect(labels.map((l) => l.name).sort()).toEqual(['imported', 'ux']);
  });

  it('is IDEMPOTENT — a re-run of unchanged issues SKIPs (no duplicates); a changed issue UPDATEs in place', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const issues = [
      makeSourceIssue({ externalId: 'ACME-1', title: 'First', status: 'todo' }),
      makeSourceIssue({ externalId: 'ACME-2', title: 'Second', status: 'todo' }),
    ];

    // First run — two creates.
    const run1 = summaryOf(
      await drain(
        claimAndRunImport({
          importId,
          connector: fakeConnector('jira', issues),
          mapping: MAPPING,
          ctx: await resolveCtx(fx),
        }),
      ),
    );
    expect(run1.counts).toMatchObject({ created: 2, updated: 0 });
    const afterFirst = await adminDb.workItem.count({ where: { projectId: fx.projectId } });
    expect(afterFirst).toBe(2);

    // Second run, IDENTICAL issues — all skip, zero new work items.
    const run2 = summaryOf(
      await drain(
        claimAndRunImport({
          importId,
          connector: fakeConnector('jira', issues),
          mapping: MAPPING,
          ctx: await resolveCtx(fx),
        }),
      ),
    );
    expect(run2.counts).toMatchObject({ created: 0, updated: 0, skipped: 2 });
    const workItemCount = await adminDb.workItem.count({ where: { projectId: fx.projectId } });
    expect(workItemCount).toBe(2);

    // Third run — ACME-1 changed at source → UPDATE the SAME work item, still no dupe.
    const mapBefore = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(fx.projectId, 'jira', 'ACME-1', tx),
    );
    const run3 = summaryOf(
      await drain(
        claimAndRunImport({
          importId,
          connector: fakeConnector('jira', [
            makeSourceIssue({ externalId: 'ACME-1', title: 'First (edited)', status: 'todo' }),
            makeSourceIssue({ externalId: 'ACME-2', title: 'Second', status: 'todo' }),
          ]),
          mapping: MAPPING,
          ctx: await resolveCtx(fx),
        }),
      ),
    );
    expect(run3.counts).toMatchObject({ created: 0, updated: 1, skipped: 1 });
    const workItemCount2 = await adminDb.workItem.count({ where: { projectId: fx.projectId } });
    expect(workItemCount2).toBe(2);
    const mapAfter = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(fx.projectId, 'jira', 'ACME-1', tx),
    );
    // Same mapped work item; the edited title is now on it.
    expect(mapAfter?.workItemId).toBe(mapBefore?.workItemId);
    const edited = await adminDb.workItem.findUnique({ where: { id: mapAfter!.workItemId } });
    expect(edited?.title).toBe('First (edited)');
  });

  it('resolves the PARENT edge in a 2nd pass even when the child imports BEFORE its parent (subtask restored)', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    // Child (a subtask) comes FIRST; its parent story comes after.
    const connector = fakeConnector('jira', [
      makeSourceIssue({
        externalId: 'CHILD',
        title: 'Child',
        type: 'subtask',
        parentExternalId: 'PARENT',
      }),
      makeSourceIssue({ externalId: 'PARENT', title: 'Parent', type: 'story' }),
    ]);

    const events = await drain(
      claimAndRunImport({
        importId,
        connector,
        mapping: MAPPING,
        ctx: await resolveCtx(fx),
      }),
    );
    expect(summaryOf(events).counts).toMatchObject({ created: 2, failed: 0 });

    const parentMap = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(fx.projectId, 'jira', 'PARENT', tx),
    );
    const childMap = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(fx.projectId, 'jira', 'CHILD', tx),
    );
    const child = await adminDb.workItem.findUnique({ where: { id: childMap!.workItemId } });
    // Restored to subtask AND parented to the story (the deferred-parent path).
    expect(child?.kind).toBe('subtask');
    expect(child?.parentId).toBe(parentMap!.workItemId);
  });

  it('honours the kind-parent matrix — an illegal parent edge is a WARNING, not a throw', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    // A subtask cannot parent anything → the child edge is illegal.
    const connector = fakeConnector('jira', [
      makeSourceIssue({
        externalId: 'P',
        title: 'A subtask parent',
        type: 'subtask',
        parentExternalId: 'GP',
      }),
      makeSourceIssue({ externalId: 'GP', title: 'Grandparent', type: 'story' }),
      makeSourceIssue({
        externalId: 'C',
        title: 'Child of a subtask',
        type: 'task',
        parentExternalId: 'P',
      }),
    ]);

    const events = await drain(
      claimAndRunImport({
        importId,
        connector,
        mapping: MAPPING,
        ctx: await resolveCtx(fx),
      }),
    );
    // No throw; all three created; the illegal edge surfaced a warning.
    expect(summaryOf(events).counts).toMatchObject({ created: 3, failed: 0 });
    const warned = events.some(
      (e) => e.type === 'item' && e.warnings.some((w) => /cannot parent/.test(w)),
    );
    expect(warned).toBe(true);
    // The child of the (illegal) subtask parent was left unparented (not 500'd).
    const cMap = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(fx.projectId, 'jira', 'C', tx),
    );
    const c = await adminDb.workItem.findUnique({ where: { id: cMap!.workItemId } });
    expect(c?.parentId).toBeNull();
  });

  it('records a per-issue PARTIAL failure and COMMITS the rest of the run', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const connector = fakeConnector('jira', [
      makeSourceIssue({ externalId: 'OK-1', title: 'Fine' }),
      makeSourceIssue({ externalId: 'BAD', title: 'Boom' }),
      makeSourceIssue({ externalId: 'OK-2', title: 'Also fine' }),
    ]);
    // Force ONLY the BAD issue's classify to throw (the idempotency-lookup seam).
    const deps: ImportEngineDeps = {
      lookupExisting: async (p, s, externalId) => {
        if (externalId === 'BAD') throw new Error('lookup blew up');
        return withWorkspaceServiceContext(fx.workspaceId, (tx) =>
          importedIssueRepository.findBySourceId(p, s, externalId, tx),
        );
      },
    };

    const events = await drain(
      claimAndRunImport({ importId, connector, mapping: MAPPING, ctx: await resolveCtx(fx) }, deps),
    );

    const summary = summaryOf(events);
    expect(summary.counts).toMatchObject({ created: 2, failed: 1 });
    expect(summary.status).toBe('partially_failed');
    const workItemCount = await adminDb.workItem.count({ where: { projectId: fx.projectId } });
    expect(workItemCount).toBe(2);
    const failed = events.find((e) => e.type === 'item' && e.error);
    expect(failed && failed.type === 'item' && failed.externalId).toBe('BAD');
  });

  // MOTIR-13865: the run reads a page's errors by the preview's rule, so nothing
  // the preview called importable comes back as a failure.
  it('fails only the issue the source could not give; a note on one that arrived is not a failure', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const connector = fakeConnector(
      'jira',
      [makeSourceIssue({ externalId: 'HERE', title: 'Arrived' })],
      [
        { externalId: 'HERE', message: 'comments unavailable' },
        { externalId: 'GONE', message: 'map failed' },
        { externalId: null, message: 'no id at all' },
      ],
    );

    const events = await drain(
      claimAndRunImport({
        importId,
        connector,
        mapping: MAPPING,
        ctx: await resolveCtx(fx),
      }),
    );

    expect(summaryOf(events).counts).toEqual({ created: 1, updated: 0, skipped: 0, failed: 2 });
    const items = events.flatMap((e) => (e.type === 'item' ? [e] : []));
    expect(items.map((e) => [e.externalId, e.error])).toEqual([
      ['HERE', undefined],
      ['GONE', 'map failed'],
      ['(unknown)', 'no id at all'],
    ]);
    expect(items.map((e) => e.notes)).toEqual([['comments unavailable'], undefined, undefined]);
  });

  // MOTIR-13886: comments are imported once, so an issue created while the source
  // refused them has to be recorded, or no later run ever adds them.
  describe('an issue whose comments the source could not give', () => {
    const comment = (body: string) => ({
      authorEmail: null,
      authorName: 'octo',
      body,
      createdAt: '2026-01-02T00:00:00Z',
    });
    const attributed = (body: string) =>
      `_Imported comment — originally by octo on 2026-01-02T00:00:00Z_\n\n${body}`;
    const REFUSED = makeSourceIssue({
      externalId: 'GH-1',
      title: 'Commented',
      commentsUnavailable: true,
    });
    const GIVEN = {
      ...REFUSED,
      commentsUnavailable: false,
      comments: [comment('a'), comment('b')],
    };
    const NOTE: SourceIssueError = {
      externalId: 'GH-1',
      message: 'comments unavailable: 502',
      about: 'comments',
    };

    async function setup() {
      const fx = await makeWorkItemFixture();
      const importId = await makeDraftImport(fx);
      const ctx = await resolveCtx(fx);
      const run = async (issue: SourceIssue, errors: SourceIssueError[] = []) => {
        const connector = fakeConnector('github', [issue], errors);
        const events = await drain(
          claimAndRunImport({ importId, connector, mapping: MAPPING, ctx }),
        );
        const item = events.find((e) => e.type === 'item');
        if (item?.type !== 'item') throw new Error('no item event');
        return item;
      };
      const mapped = () =>
        adminDb.importedIssue.findFirstOrThrow({ where: { projectId: fx.projectId } });
      const bodies = async () => {
        const rows = await adminDb.comment.findMany({ orderBy: { createdAt: 'asc' } });
        return rows.map((r) => r.bodyMd);
      };
      return { fx, run, mapped, bodies };
    }

    it('gets them from the first re-run that has them, and only once', async () => {
      const { run, mapped, bodies } = await setup();

      const first = await run(REFUSED, [
        NOTE,
        { externalId: 'GH-2', message: 'this one sends the run to Retry' },
      ]);
      expect(first).toMatchObject({ plan: 'create', notes: [NOTE.message] });
      expect((await mapped()).commentsMissing).toBe(true);
      expect(await bodies()).toEqual([]);

      const retry = await run(GIVEN);
      expect(retry).toMatchObject({ plan: 'update', warnings: [] });
      expect(await bodies()).toEqual([attributed('a'), attributed('b')]);
      expect((await mapped()).commentsMissing).toBe(false);

      const later = await run({ ...GIVEN, comments: [comment('a'), comment('b'), comment('c')] });
      expect(later.warnings).toEqual([
        'source comments are imported once, on first import — not re-synced',
      ]);
      expect(await bodies()).toHaveLength(2);
    });

    it('stays marked while the source still refuses, also when its other fields change', async () => {
      const { run, mapped, bodies } = await setup();
      await run(REFUSED, [NOTE]);

      expect(await run(REFUSED, [NOTE])).toMatchObject({ plan: 'skip', notes: [NOTE.message] });
      expect(await run({ ...REFUSED, title: 'Renamed' }, [NOTE])).toMatchObject({
        plan: 'update',
        notes: [NOTE.message],
      });
      expect((await mapped()).commentsMissing).toBe(true);

      await run({ ...GIVEN, title: 'Renamed' });
      expect(await bodies()).toHaveLength(2);
    });

    it('adds only the rest when an earlier re-run stopped half way through them', async () => {
      const { fx, run, mapped, bodies } = await setup();
      await run(REFUSED, [NOTE]);
      const { workItemId } = await mapped();
      await commentsService.addComment(workItemId, { bodyMd: attributed('a') }, fx.ctx);

      await run(GIVEN);

      expect(await bodies()).toEqual([attributed('a'), attributed('b')]);
    });

    it('is not marked when its comments came in with the first import', async () => {
      const { run, mapped, bodies } = await setup();
      await run(GIVEN);

      // Nor is it reported as incomplete: nothing is missing (MOTIR-13902). A note on
      // anything else of the issue still is.
      const NO_TITLE = { externalId: 'GH-1', message: 'no title' };
      const again = await run(REFUSED, [NOTE, NO_TITLE]);
      expect(again).toMatchObject({ plan: 'update', notes: ['no title'] });
      expect(await run(REFUSED, [NOTE])).not.toHaveProperty('notes');
      expect((await mapped()).commentsMissing).toBe(false);

      await run(GIVEN);
      expect(await bodies()).toHaveLength(2);
    });
  });

  // MOTIR-13897: the mapping is written with the work item, so a write that fails
  // after it leaves something a later run can find.
  describe('an issue that fails after its work item was created', () => {
    const BAD_LABEL = 'x'.repeat(300);
    const comment = (body: string) => ({
      authorEmail: null,
      authorName: 'octo',
      body,
      createdAt: null,
    });
    const attributed = (body: string) => `_Imported comment — originally by octo_\n\n${body}`;

    async function setup() {
      const fx = await makeWorkItemFixture();
      const importId = await makeDraftImport(fx);
      const ctx = await resolveCtx(fx);
      const run = (...issues: SourceIssue[]) =>
        drain(
          claimAndRunImport({
            importId,
            connector: fakeConnector('github', issues),
            mapping: MAPPING,
            ctx,
          }),
        );
      const items = () =>
        adminDb.workItem.findMany({
          where: { projectId: fx.projectId },
          include: { labels: true },
          orderBy: { key: 'asc' },
        });
      const mapped = () =>
        adminDb.importedIssue.findFirstOrThrow({ where: { projectId: fx.projectId } });
      const bodies = async () => {
        const rows = await adminDb.comment.findMany({ orderBy: { createdAt: 'asc' } });
        return rows.map((r) => r.bodyMd);
      };
      return { run, items, mapped, bodies };
    }

    it('is updated, not created again, by every retry — and counts once as failed', async () => {
      const { run, items, mapped } = await setup();
      const issue = makeSourceIssue({
        externalId: 'GH-1',
        title: 'Long label',
        labels: [BAD_LABEL],
      });

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const summary = summaryOf(await run(issue));
        expect(summary.counts).toEqual({ created: 0, updated: 0, skipped: 0, failed: 1 });
        // The work item is there, so this is not an import that brought nothing.
        expect(summary.status).toBe('partially_failed');
      }
      const [item, ...others] = await items();
      expect(others).toEqual([]);
      expect(await mapped()).toMatchObject({ workItemId: item?.id, sourceHash: null });

      const fixed = { ...issue, labels: ['short'] };
      const retry = summaryOf(await run(fixed));
      expect(retry).toMatchObject({
        counts: { created: 0, updated: 1, skipped: 0, failed: 0 },
        status: 'succeeded',
      });
      expect((await items()).map((i) => [i.id, i.labels.length])).toEqual([[item?.id, 1]]);
      expect(summaryOf(await run(fixed)).counts.skipped).toBe(1);
    });

    it('gets the comments it is still missing from the retry, each one once', async () => {
      const { run, items, mapped, bodies } = await setup();
      const issue = makeSourceIssue({ externalId: 'GH-1' });
      // The two identical ones are two comments.
      const comments = [comment('+1'), comment('why'), comment('+1')];
      const write = commentsService.addComment;
      const addComment = vi.spyOn(commentsService, 'addComment');
      addComment.mockImplementationOnce(write).mockRejectedValueOnce(new Error('write failed'));

      const first = summaryOf(await run({ ...issue, comments }));
      addComment.mockRestore();
      expect(first.counts).toMatchObject({ created: 0, failed: 1 });
      expect(await bodies()).toEqual([attributed('+1')]);
      expect(await mapped()).toMatchObject({ sourceHash: null, commentsMissing: true });

      const retry = summaryOf(await run({ ...issue, comments }));
      expect(retry.counts).toMatchObject({ updated: 1, failed: 0 });
      expect(await bodies()).toEqual([attributed('+1'), attributed('why'), attributed('+1')]);
      expect((await mapped()).commentsMissing).toBe(false);
      expect(await items()).toHaveLength(1);
    });

    it('still parents the children that came in with it', async () => {
      const { run, items } = await setup();
      await run(
        makeSourceIssue({
          externalId: 'GH-2',
          title: 'Child',
          type: 'bug',
          parentExternalId: 'GH-1',
        }),
        makeSourceIssue({
          externalId: 'GH-1',
          title: 'Parent',
          type: 'story',
          labels: [BAD_LABEL],
        }),
      );

      const [child, parent] = await items();
      expect(child).toMatchObject({ title: 'Child', parentId: parent?.id });
    });

    it('gets its own parent from the retry, when that parent has not changed since', async () => {
      const { run, items } = await setup();
      const parent = makeSourceIssue({ externalId: 'GH-1', title: 'Parent', type: 'story' });
      const child = makeSourceIssue({
        externalId: 'GH-2',
        title: 'Child',
        parentExternalId: 'GH-1',
      });
      await run(parent, { ...child, labels: [BAD_LABEL] });

      expect(summaryOf(await run(parent, child)).counts).toMatchObject({ updated: 1, skipped: 1 });
      const [parentItem, childItem] = await items();
      expect(childItem).toMatchObject({ kind: 'task', parentId: parentItem?.id });
    });

    it('counts a failed UPDATE once too', async () => {
      const { run, items } = await setup();
      const issue = makeSourceIssue({ externalId: 'GH-1' });
      await run(issue);

      const summary = summaryOf(await run({ ...issue, labels: [BAD_LABEL] }));
      expect(summary.counts).toEqual({ created: 0, updated: 0, skipped: 0, failed: 1 });
      expect(await items()).toHaveLength(1);
    });
  });

  it('is the SAME engine as the preview — preview classifies CREATE, the run persists, a re-preview classifies SKIP', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const issues = [makeSourceIssue({ externalId: 'ACME-9', title: 'Once', status: 'todo' })];
    const ctx = await resolveCtx(fx);

    const before = await importEngineService.preview('jira', issues, MAPPING, ctx);
    expect(before[0]!.plan).toBe('create');

    await drain(
      claimAndRunImport({
        importId,
        connector: fakeConnector('jira', issues),
        mapping: MAPPING,
        ctx,
      }),
    );

    // The identical classify path now sees the mapping row → SKIP (unchanged).
    const after = await importEngineService.preview('jira', issues, MAPPING, await resolveCtx(fx));
    expect(after[0]!.plan).toBe('skip');
  });

  it('rejects a second CONCURRENT run of the same import (the run-status guard)', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    // Mark it running out-of-band to simulate an in-flight run.
    await adminDb.$transaction((tx) =>
      importRepository.update(importId, { status: 'running' }, tx),
    );

    const gen = claimAndRunImport({
      importId,
      connector: fakeConnector('jira', [makeSourceIssue()]),
      mapping: MAPPING,
      ctx: await resolveCtx(fx),
    });
    await expect(drain(gen)).rejects.toThrow(/already running/i);
  });

  // ── A run that does not finish (MOTIR-13885) ────────────────────────────
  // A source that fails part way must not leave the import `running`: nothing
  // would ever close it, and every later run of it would be refused.

  it('closes the import as failed, with the counts so far, when the source fails on a later page', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const ctx = await resolveCtx(fx);
    const run = (connector: IssueSourceConnector) =>
      drain(claimAndRunImport({ importId, connector, mapping: MAPPING, ctx }));

    await expect(run(failingOnPage2())).rejects.toThrow('502');

    expect(await readImport(importId)).toMatchObject({
      status: 'failed',
      createdCount: 1,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
    });

    // The same import runs again, and brings in only what the first run missed.
    const retry = fakeConnector('jira', [
      makeSourceIssue({ externalId: 'ACME-1' }),
      makeSourceIssue({ externalId: 'ACME-2' }),
    ]);
    const summary = summaryOf(await run(retry));
    expect(summary).toMatchObject({
      status: 'succeeded',
      counts: { created: 1, updated: 0, skipped: 1, failed: 0 },
    });
    expect(await adminDb.workItem.count({ where: { projectId: fx.projectId } })).toBe(2);
  });

  it('closes the import when its consumer stops reading part way', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const gen = claimAndRunImport({
      importId,
      connector: fakeConnector('jira', [
        makeSourceIssue({ externalId: 'ACME-1' }),
        makeSourceIssue({ externalId: 'ACME-2' }),
      ]),
      mapping: MAPPING,
      ctx: await resolveCtx(fx),
    });
    await gen.next();
    await gen.return(undefined);

    expect(await readImport(importId)).toMatchObject({ status: 'failed', createdCount: 1 });
  });

  describe('an issue whose parent and links were not wired', () => {
    const parent = makeSourceIssue({ externalId: 'ACME-1', title: 'Parent', type: 'story' });
    const child = makeSourceIssue({
      externalId: 'ACME-2',
      title: 'Child',
      type: 'subtask',
      parentExternalId: 'ACME-1',
      links: [{ type: 'relates', targetExternalId: 'ACME-3' }],
    });
    const other = makeSourceIssue({ externalId: 'ACME-3', title: 'Other' });

    async function setup() {
      const fx = await makeWorkItemFixture();
      const importId = await makeDraftImport(fx);
      const ctx = await resolveCtx(fx);
      const run = (connector: IssueSourceConnector) =>
        drain(claimAndRunImport({ importId, connector, mapping: MAPPING, ctx }));
      const ctxOf = { userId: fx.ownerId, workspaceId: fx.workspaceId };
      const item = (title: string) =>
        adminDb.workItem.findFirstOrThrow({ where: { projectId: fx.projectId, title } });
      const expectWired = async () => {
        expect(await item('Child')).toMatchObject({
          kind: 'subtask',
          parentId: (await item('Parent')).id,
        });
        // One relationship: a symmetric link is stored once in each direction.
        const links = await adminDb.workItemLink.findMany();
        const ends = [(await item('Child')).id, (await item('Other')).id];
        expect(links.map((l) => [l.fromId, l.toId]).sort()).toEqual(
          [ends, [...ends].reverse()].sort(),
        );
      };
      const edgesPending = async (externalId: string) =>
        (await adminDb.importedIssue.findFirstOrThrow({ where: { externalId } })).edgesPending;
      const moveChildTo = async (parentId: string | null) =>
        workItemsService.updateWorkItem((await item('Child')).id, { parentId }, ctxOf);
      /** A person moves the child under another story in Motir; answers that story. */
      const moveChild = async () => {
        const story = await createTestWorkItem(fx, { kind: 'story', title: 'Chosen by a person' });
        await workItemsService.updateWorkItem(
          (await item('Child')).id,
          { parentId: story.id },
          ctxOf,
        );
        return story.id;
      };
      return { run, expectWired, item, edgesPending, moveChild, moveChildTo };
    }

    it('gets them from the retry of a run that ended before they were written', async () => {
      const { run, expectWired } = await setup();
      const issues = [parent, child, other];
      const cutShort: IssueSourceConnector = {
        ...fakeConnector('jira', []),
        async listIssues(cursor: string | null): Promise<SourceIssuePage> {
          if (cursor === null) return { issues, nextCursor: 'page-2', errors: [] };
          throw new Error('502');
        },
      };
      await expect(run(cutShort)).rejects.toThrow('502');

      const retry = summaryOf(await run(fakeConnector('jira', issues)));
      expect(retry).toMatchObject({
        status: 'succeeded',
        counts: { created: 0, updated: 0, skipped: 3, failed: 0 },
      });
      await expectWired();
      // All in now, so the next run has nothing to do.
      expect(summaryOf(await run(fakeConnector('jira', issues))).counts.skipped).toBe(3);
    });

    it('gets them from the retry that brings in the parent the source could not give', async () => {
      const { run, expectWired, edgesPending } = await setup();
      const unread = [{ externalId: 'ACME-1', message: 'could not read ACME-1' }];
      const first = summaryOf(await run(fakeConnector('jira', [child, other], unread)));
      expect(first.counts).toMatchObject({ created: 2, failed: 1 });
      expect(await edgesPending('ACME-2')).toBe(true);

      const retry = summaryOf(await run(fakeConnector('jira', [parent, child, other])));
      expect(retry.counts).toEqual({ created: 1, updated: 0, skipped: 2, failed: 0 });
      await expectWired();
      expect(await edgesPending('ACME-2')).toBe(false);
    });

    it('is settled when only the UPDATE of its parent failed, so a later import keeps a move', async () => {
      const { run, expectWired, item, edgesPending, moveChild } = await setup();
      await run(fakeConnector('jira', [parent, child, other]));

      // Both change in the source, and the parent's own update fails.
      const changed = [
        { ...parent, descriptionMd: 'edited' },
        { ...child, descriptionMd: 'edited' },
        other,
      ];
      const update = workItemsService.updateWorkItem;
      const parentId = (await item('Parent')).id;
      const spy = vi
        .spyOn(workItemsService, 'updateWorkItem')
        .mockImplementation((id, ...rest) =>
          id === parentId ? Promise.reject(new Error('write failed')) : update(id, ...rest),
        );
      const second = summaryOf(await run(fakeConnector('jira', changed)));
      spy.mockRestore();
      expect(second.counts).toEqual({ created: 0, updated: 1, skipped: 1, failed: 1 });
      await expectWired();
      expect(await edgesPending('ACME-2')).toBe(false);

      const chosen = await moveChild();
      const third = summaryOf(await run(fakeConnector('jira', changed)));
      expect(third.counts).toEqual({ created: 0, updated: 1, skipped: 2, failed: 0 });
      expect((await item('Child')).parentId).toBe(chosen);
    });

    it('still owes only the link when its parent is wired, so the retry keeps a move', async () => {
      const { run, item, edgesPending, moveChild } = await setup();
      const unread = [{ externalId: 'ACME-3', message: 'could not read ACME-3' }];
      await run(fakeConnector('jira', [parent, child], unread));
      expect((await item('Child')).parentId).toBe((await item('Parent')).id);
      expect(await edgesPending('ACME-2')).toBe(true);

      const chosen = await moveChild();
      // Still unread: the issue goes on owing the link, and only the link.
      await run(fakeConnector('jira', [parent, child], unread));
      expect(await edgesPending('ACME-2')).toBe(true);
      expect((await item('Child')).parentId).toBe(chosen);

      await run(fakeConnector('jira', [parent, child, other]));
      expect((await item('Child')).parentId).toBe(chosen);
      const links = await adminDb.workItemLink.findMany({
        where: { fromId: (await item('Child')).id },
      });
      expect(links.map((l) => l.toId)).toEqual([(await item('Other')).id]);
      expect(await edgesPending('ACME-2')).toBe(false);
    });

    it('keeps a parent a person set while the source parent was still owed', async () => {
      const { run, item, moveChild } = await setup();
      const unread = [{ externalId: 'ACME-1', message: 'could not read ACME-1' }];
      await run(fakeConnector('jira', [child, other], unread));
      const chosen = await moveChild();
      const again = summaryOf(await run(fakeConnector('jira', [parent, child, other])));
      expect(again.counts).toEqual({ created: 1, updated: 0, skipped: 2, failed: 0 });
      expect((await item('Child')).parentId).toBe(chosen);
    });

    it('wires a parent that was out of the first run while a link was owed', async () => {
      const { run, expectWired, edgesPending } = await setup();
      const unread = [{ externalId: 'ACME-3', message: 'could not read ACME-3' }];
      await run(fakeConnector('jira', [child], unread));
      expect(await edgesPending('ACME-2')).toBe(true);
      await run(fakeConnector('jira', [parent, child, other]));
      await expectWired();
    });

    it('follows a parent changed in the source, unless a person moved the child since', async () => {
      const { run, item, moveChild } = await setup();
      const connector = (...issues: SourceIssue[]) => fakeConnector('jira', issues);
      await run(connector(parent, child, other));
      const newParent = makeSourceIssue({ externalId: 'ACME-4', title: 'New', type: 'story' });
      const moved = { ...child, parentExternalId: 'ACME-4' };
      const unread = [{ externalId: 'ACME-4', message: 'could not read ACME-4' }];

      // The child keeps its old source parent until the new one comes in.
      await run(fakeConnector('jira', [parent, moved, other], unread));
      expect((await item('Child')).parentId).toBe((await item('Parent')).id);
      await run(connector(parent, newParent, moved, other));
      expect((await item('Child')).parentId).toBe((await item('New')).id);

      const back = { ...child, parentExternalId: 'ACME-5' };
      const last = makeSourceIssue({ externalId: 'ACME-5', title: 'Last', type: 'story' });
      const unreadLast = [{ externalId: 'ACME-5', message: 'could not read ACME-5' }];
      await run(fakeConnector('jira', [parent, newParent, back, other], unreadLast));
      const chosen = await moveChild();
      const events = await run(connector(parent, newParent, back, other, last));
      expect((await item('Child')).parentId).toBe(chosen);
      expect(JSON.stringify(events)).toContain('its parent was changed in Motir');
    });

    it('keeps a parent a person set while the source edits the child and still owes its parent', async () => {
      const { run, item, moveChild } = await setup();
      const unread = [{ externalId: 'ACME-1', message: 'could not read ACME-1' }];
      await run(fakeConnector('jira', [child, other], unread));
      const chosen = await moveChild();
      // Every edit writes the child again, and none of them forgets the move.
      let edited = child;
      for (const descriptionMd of ['edited', 'edited again']) {
        edited = { ...child, descriptionMd };
        const again = summaryOf(await run(fakeConnector('jira', [edited, other], unread)));
        expect(again.counts).toEqual({ created: 0, updated: 1, skipped: 1, failed: 1 });
        expect((await item('Child')).parentId).toBe(chosen);
      }
      const last = summaryOf(await run(fakeConnector('jira', [parent, edited, other])));
      expect(last.counts).toEqual({ created: 1, updated: 0, skipped: 2, failed: 0 });
      expect((await item('Child')).parentId).toBe(chosen);
    });

    it('keeps a parent a person set when the source edits the child, and says so each time', async () => {
      const { run, item, moveChild } = await setup();
      await run(fakeConnector('jira', [parent, child, other]));
      const chosen = await moveChild();
      for (const descriptionMd of ['edited', 'edited again']) {
        const edited = { ...child, descriptionMd };
        const events = await run(fakeConnector('jira', [parent, edited, other]));
        expect(summaryOf(events).counts).toEqual({ created: 0, updated: 1, skipped: 2, failed: 0 });
        expect(JSON.stringify(events)).toContain(
          'parent \\"ACME-1\\" of \\"ACME-2\\" not applied — its parent was changed in Motir',
        );
        expect(await item('Child')).toMatchObject({ parentId: chosen, descriptionMd });
      }
    });

    it('keeps a parent a person set when the source names a new one that comes in one import later', async () => {
      const { run, item, moveChild } = await setup();
      await run(fakeConnector('jira', [parent, child, other]));
      const chosen = await moveChild();
      const newParent = makeSourceIssue({ externalId: 'ACME-4', title: 'New', type: 'story' });
      const moved = { ...child, parentExternalId: 'ACME-4' };
      const unread = [{ externalId: 'ACME-4', message: 'could not read ACME-4' }];
      const first = await run(fakeConnector('jira', [parent, moved, other], unread));
      expect(JSON.stringify(first)).toContain('its parent was changed in Motir');
      expect((await item('Child')).parentId).toBe(chosen);

      const last = await run(fakeConnector('jira', [parent, newParent, moved, other]));
      expect(summaryOf(last).counts).toEqual({ created: 1, updated: 0, skipped: 3, failed: 0 });
      expect(JSON.stringify(last)).toContain('its parent was changed in Motir');
      expect((await item('Child')).parentId).toBe(chosen);
    });

    it('keeps a child a person moved to the top level', async () => {
      const { run, item, moveChildTo } = await setup();
      const task = { ...child, type: 'task' };
      await run(fakeConnector('jira', [parent, task, other]));
      await moveChildTo(null);
      await run(fakeConnector('jira', [parent, { ...task, descriptionMd: 'edited' }, other]));
      expect((await item('Child')).parentId).toBeNull();
    });

    it('follows every parent changed in the source while nobody moved the child', async () => {
      const { run, item } = await setup();
      await run(fakeConnector('jira', [parent, child, other]));
      const stories = ['ACME-4', 'ACME-5'].map((externalId) =>
        makeSourceIssue({ externalId, title: externalId, type: 'story' }),
      );
      for (const { externalId } of stories) {
        const moved = { ...child, parentExternalId: externalId };
        const events = await run(fakeConnector('jira', [parent, ...stories, moved, other]));
        expect((await item('Child')).parentId).toBe((await item(externalId)).id);
        expect(JSON.stringify(events)).not.toContain('not applied');
      }
    });

    it('follows the source again once a person puts the child back, or where the source has it', async () => {
      const { run, item, moveChild, moveChildTo } = await setup();
      const next = makeSourceIssue({ externalId: 'ACME-4', title: 'New', type: 'story' });
      const all = (edited: SourceIssue) => fakeConnector('jira', [parent, next, edited, other]);
      await run(all(child));
      await moveChild();
      await moveChildTo((await item('Parent')).id);
      await run(all({ ...child, parentExternalId: 'ACME-4' }));
      expect((await item('Child')).parentId).toBe((await item('New')).id);

      // The person is ahead of the source, which then names the same parent.
      await moveChildTo((await item('Parent')).id);
      await run(all({ ...child, descriptionMd: 'edited' }));
      await run(all({ ...child, parentExternalId: 'ACME-4' }));
      expect((await item('Child')).parentId).toBe((await item('New')).id);
    });

    it('still takes a type changed in the source for a child a person moved', async () => {
      const { run, item, moveChild } = await setup();
      const task = { ...child, type: 'task' };
      await run(fakeConnector('jira', [parent, task, other]));
      const chosen = await moveChild();
      await run(fakeConnector('jira', [parent, { ...child, type: 'bug' }, other]));
      expect(await item('Child')).toMatchObject({ parentId: chosen, kind: 'bug' });

      // A type that cannot sit under the person's parent is a warning.
      const events = await run(fakeConnector('jira', [parent, { ...child, type: 'story' }, other]));
      expect(await item('Child')).toMatchObject({ parentId: chosen, kind: 'bug' });
      expect(JSON.stringify(events)).toContain('could not set type of \\"ACME-2\\"');
    });

    it('tries a parent it could not set again on the next update', async () => {
      const { run, item, expectWired } = await setup();
      const update = workItemsService.updateWorkItem;
      const spy = vi
        .spyOn(workItemsService, 'updateWorkItem')
        .mockImplementation((id, patch, ...rest) =>
          patch.parentId ? Promise.reject(new Error('write failed')) : update(id, patch, ...rest),
        );
      const first = await run(fakeConnector('jira', [parent, child, other]));
      spy.mockRestore();
      expect(JSON.stringify(first)).toContain('could not set parent of \\"ACME-2\\": write failed');
      expect((await item('Child')).parentId).toBeNull();
      await run(fakeConnector('jira', [parent, { ...child, descriptionMd: 'edited' }, other]));
      await expectWired();
    });

    it('restores the kind of a child a person already put under its source parent', async () => {
      const { run, item, moveChildTo, expectWired } = await setup();
      const issues = [parent, child, other];
      const cutShort: IssueSourceConnector = {
        ...fakeConnector('jira', []),
        async listIssues(cursor: string | null): Promise<SourceIssuePage> {
          if (cursor === null) return { issues, nextCursor: 'page-2', errors: [] };
          throw new Error('502');
        },
      };
      await expect(run(cutShort)).rejects.toThrow('502');
      await moveChildTo((await item('Parent')).id);
      await run(fakeConnector('jira', issues));
      await expectWired();
    });
  });

  it('still reports the source error when the import cannot be closed', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const connector = failingOnPage2(async () => {
      vi.spyOn(importRepository, 'updateRun').mockRejectedValue(new Error('connection lost'));
    });

    await expect(
      drain(
        claimAndRunImport({
          importId,
          connector,
          mapping: MAPPING,
          ctx: await resolveCtx(fx),
        }),
      ),
    ).rejects.toThrow('502');
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it('takes over an import whose process died, and starts its counts again', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    await adminDb.import.update({
      where: { id: importId },
      data: {
        status: 'running',
        createdCount: 50,
        updatedAt: new Date(Date.now() - IMPORT_RUN_LEASE_MS - 1_000),
      },
    });

    const events = await drain(
      claimAndRunImport({
        importId,
        connector: fakeConnector('jira', [makeSourceIssue()]),
        mapping: MAPPING,
        ctx: await resolveCtx(fx),
      }),
    );

    expect(summaryOf(events).status).toBe('succeeded');
    expect(await readImport(importId)).toMatchObject({ status: 'succeeded', createdCount: 1 });
  });

  it('lets only one of two runs started at the same moment claim the import', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const ctx = await resolveCtx(fx);
    const start = () =>
      drain(
        claimAndRunImport({
          importId,
          connector: fakeConnector('jira', [makeSourceIssue()]),
          mapping: MAPPING,
          ctx,
        }),
      );

    const results = await Promise.allSettled([start(), start(), start(), start()]);

    // A run that starts after another has finished is a legal re-run (a SKIP), so
    // the claim under test is that the issue was never created twice.
    const refused = results.filter((r) => r.status === 'rejected');
    for (const r of refused) expect(r.reason).toBeInstanceOf(ImportAlreadyRunningError);
    expect(refused.length).toBeGreaterThan(0);
    expect(await adminDb.workItem.count({ where: { projectId: fx.projectId } })).toBe(1);
  });

  it('keeps a slow run alive while the source takes long over a page', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const ctx = await resolveCtx(fx);
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const slow: IssueSourceConnector = {
      ...fakeConnector('jira', []),
      async listIssues() {
        // The run was claimed long ago and this page is still on its way.
        await adminDb.import.update({
          where: { id: importId },
          data: { updatedAt: new Date(Date.now() - IMPORT_RUN_LEASE_MS - 1_000) },
        });
        // And nobody has renewed it for a heartbeat.
        const realNow = Date.now;
        vi.spyOn(Date, 'now').mockImplementation(() => realNow() + IMPORT_RUN_HEARTBEAT_MS);
        await answered;
        return { issues: [makeSourceIssue()], nextCursor: null, errors: [] };
      },
    };
    const running = drain(claimAndRunImport({ importId, connector: slow, mapping: MAPPING, ctx }));
    await vi.waitFor(async () => {
      const row = await readImport(importId);
      expect(row.status).toBe('running');
      expect(Date.now() - row.updatedAt.getTime()).toBeLessThan(IMPORT_RUN_LEASE_MS);
    }, 10_000);
    await expect(
      drain(
        claimAndRunImport({
          importId,
          connector: fakeConnector('jira', []),
          mapping: MAPPING,
          ctx,
        }),
      ),
    ).rejects.toBeInstanceOf(ImportAlreadyRunningError);
    answer();
    expect(summaryOf(await running).status).toBe('succeeded');
  });

  it('beats between issues too, and a beat that cannot be written does not end the run', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const ctx = await resolveCtx(fx);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const gen = claimAndRunImport({
      importId,
      connector: fakeConnector('jira', [
        makeSourceIssue({ externalId: 'ACME-1' }),
        makeSourceIssue({ externalId: 'ACME-2' }),
        makeSourceIssue({ externalId: 'ACME-3', parentExternalId: 'NOPE' }),
      ]),
      mapping: MAPPING,
      ctx,
    });

    await gen.next();
    expect((await readImport(importId)).createdCount).toBe(0);
    now += IMPORT_RUN_HEARTBEAT_MS;
    await gen.next(); // ACME-1 was followed by a beat on the way to ACME-2.
    expect((await readImport(importId)).createdCount).toBe(1);

    now += IMPORT_RUN_HEARTBEAT_MS;
    const update = vi
      .spyOn(importRepository, 'updateRun')
      .mockRejectedValueOnce(new Error('connection lost'));
    const rest = await drain(gen);
    update.mockRestore();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(summaryOf(rest)).toMatchObject({ status: 'succeeded', counts: { created: 3 } });
  });

  // ── A run whose job starts over (MOTIR-13898) ───────────────────────────
  // A deploy takes the worker away in the middle; the queue gives the same run to
  // another one, and the pass that was cut off may still be finishing its issue.

  async function makeInterruptedRun() {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const params = {
      importId,
      connector: fakeConnector('jira', [
        makeSourceIssue({ externalId: 'SUB', type: 'Sub', parentExternalId: 'TOP' }),
        makeSourceIssue({ externalId: 'TOP', type: 'Story' }),
        makeSourceIssue({ externalId: 'LAST' }),
      ]),
      mapping: { typeToKind: { sub: 'subtask', story: 'story' }, defaultKind: 'task' } as const,
      ctx: await resolveCtx(fx),
    };
    const runId = await claimImport(params);
    return { fx, importId, params, runId };
  }

  it('goes on with what is left, counts every issue once, and wires the parents', async () => {
    const { fx, importId, params, runId } = await makeInterruptedRun();
    const cutOff = runImportPass(params, runId);
    await cutOff.next(); // SUB
    await cutOff.next(); // TOP
    await adminDb.import.update({ where: { id: importId }, data: { createdCount: 2 } });

    const second = runImportPass(params, runId);
    await second.next();
    // The pass that lost the run writes nothing more, and does not close it.
    expect(await drain(cutOff)).toEqual([]);
    expect(await readImport(importId)).toMatchObject({ status: 'running', createdCount: 2 });

    const summary = summaryOf(await drain(second));
    expect(summary).toMatchObject({
      status: 'succeeded',
      counts: { created: 3, updated: 0, skipped: 0, failed: 0 },
    });
    const items = await adminDb.workItem.findMany({ where: { projectId: fx.projectId } });
    expect(items).toHaveLength(3);
    const top = items.find((w) => w.kind === 'story')!;
    expect(items.find((w) => w.kind === 'subtask')!.parentId).toBe(top.id);
    expect(await adminDb.importedIssue.count({ where: { edgesPending: true } })).toBe(0);
  });

  it('keeps the counts already reached when it is stopped before it caught up', async () => {
    const { importId, params, runId } = await makeInterruptedRun();
    const cutOff = runImportPass(params, runId);
    await cutOff.next();
    await cutOff.next();
    await adminDb.import.update({
      where: { id: importId },
      data: { createdCount: 2, stopRequestedAt: new Date() },
    });

    expect(summaryOf(await drain(runImportPass(params, runId))).status).toBe('stopped');
    expect(await readImport(importId)).toMatchObject({ status: 'stopped', createdCount: 2 });
  });

  it('finishes an issue the cut-off pass had only created, and counts it as created', async () => {
    const { fx, params, runId } = await makeInterruptedRun();
    const comment = { authorEmail: null, authorName: 'octo', body: 'why', createdAt: null };
    const connector = fakeConnector('github', [makeSourceIssue({ comments: [comment] })]);
    const addComment = vi
      .spyOn(commentsService, 'addComment')
      .mockImplementationOnce(() => new Promise(() => {}));
    void runImportPass({ ...params, connector }, runId).next(); // Never comes back.
    await vi.waitFor(() => expect(addComment).toHaveBeenCalledTimes(1), 10_000);

    const summary = summaryOf(await drain(runImportPass({ ...params, connector }, runId)));
    expect(summary.counts).toEqual({ created: 1, updated: 0, skipped: 0, failed: 0 });
    expect(await adminDb.workItem.count({ where: { projectId: fx.projectId } })).toBe(1);
    expect(await adminDb.comment.count()).toBe(1);
  });

  it('does not show fewer issues than before while it goes over them again', async () => {
    const { importId, params, runId } = await makeInterruptedRun();
    await adminDb.import.update({ where: { id: importId }, data: { createdCount: 2 } });
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += IMPORT_RUN_PROGRESS_MS));
    const pass = runImportPass(params, runId);
    const shown: number[] = [];
    for await (const event of pass) {
      if (event.type === 'item') shown.push((await readImport(importId)).createdCount);
    }
    expect(shown).toEqual([2, 2, 2]);
    expect((await readImport(importId)).createdCount).toBe(3);
  });

  it('counts an issue it updated as updated again, not as unchanged', async () => {
    const { params, runId } = await makeInterruptedRun();
    await drain(runImportPass(params, runId));
    const connector = fakeConnector('jira', [
      makeSourceIssue({ externalId: 'LAST', title: 'Renamed' }),
      makeSourceIssue({ externalId: 'NEW' }),
    ]);
    const next = { ...params, connector };
    const again = await claimImport(next);
    await runImportPass(next, again).next();

    const summary = summaryOf(await drain(runImportPass(next, again)));
    expect(summary.counts).toEqual({ created: 1, updated: 1, skipped: 0, failed: 0 });
  });

  it('counts an issue the source lists twice as imported once', async () => {
    const { params, runId } = await makeInterruptedRun();
    const twice = makeSourceIssue({ externalId: 'TWICE' });
    const connector = fakeConnector('jira', [twice, twice]);
    const summary = summaryOf(await drain(runImportPass({ ...params, connector }, runId)));
    expect(summary.counts).toEqual({ created: 1, updated: 0, skipped: 1, failed: 0 });
  });

  it('stops between the issues and their parents too, and the next run wires them', async () => {
    const { fx, importId, params, runId } = await makeInterruptedRun();
    const first = runImportPass(params, runId);
    for (let i = 0; i < 3; i += 1) await first.next();
    await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importRepository.requestStop(importId, tx),
    );
    expect(summaryOf(await drain(first))).toMatchObject({
      status: 'stopped',
      counts: { created: 3 },
    });
    expect(await adminDb.workItem.count({ where: { parentId: { not: null } } })).toBe(0);

    const summary = summaryOf(await drain(claimAndRunImport(params)));
    expect(summary).toMatchObject({ status: 'succeeded', counts: { skipped: 3 } });
    expect(await adminDb.workItem.count({ where: { parentId: { not: null } } })).toBe(1);
  });
});

// ── the status-on-import extension ──────────────────────────────────────────

describe('workItemsService.setImportedStatus (system-context)', () => {
  it('reaches a done-category status DIRECTLY, bypassing the interactive legal edges', async () => {
    const fx = await makeWorkItemFixture();
    const item = await createTestWorkItem(fx, { kind: 'task', title: 'x' });

    // The ordinary transition path forbids todo → done (no legal edge).
    await expect(workItemsService.updateStatus(item.id, 'done', fx.ctx)).rejects.toBeInstanceOf(
      IllegalTransitionError,
    );

    // The system/import path reaches it.
    const moved = await workItemsService.setImportedStatus(item.id, 'done', fx.ctx);
    expect(moved.status).toBe('done');
  });

  it('a re-sync that would REOPEN a card a person has since MARKED leaves its status and says why (MOTIR-6681)', async () => {
    const fx = await makeWorkItemFixture();
    const importId = await makeDraftImport(fx);
    const ctx = await resolveCtx(fx);
    const runWith = async (issues: SourceIssue[]) =>
      drain(
        claimAndRunImport({
          importId,
          connector: fakeConnector('jira', issues),
          mapping: MAPPING,
          ctx,
        }),
      );

    // Imported CLOSED, then marked by a person in Motir.
    await runWith([makeSourceIssue({ externalId: 'ACME-9', title: 'Old flow', status: 'done' })]);
    const mapped = await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
      importedIssueRepository.findBySourceId(fx.projectId, 'jira', 'ACME-9', tx),
    );
    await workItemsService.updateWorkItem(mapped!.workItemId, { obsolescence: 'outdated' }, fx.ctx);

    // The source REOPENED it (and edited it): the edit is applied, the reopen is not.
    const events = await runWith([
      makeSourceIssue({ externalId: 'ACME-9', title: 'Old flow (edited)', status: 'todo' }),
    ]);
    expect(summaryOf(events).counts).toMatchObject({ updated: 1, failed: 0 });
    const item = events.find((e) => e.type === 'item');
    expect(item && item.type === 'item' ? item.warnings.join(' ') : '').toContain('not applied');
    const row = await adminDb.workItem.findUniqueOrThrow({ where: { id: mapped!.workItemId } });
    expect(row).toMatchObject({
      status: 'done',
      obsolescence: 'outdated',
      title: 'Old flow (edited)',
    });
  });

  it('still validates the target is a REAL project status', async () => {
    const fx = await makeWorkItemFixture();
    const item = await createTestWorkItem(fx, { kind: 'task', title: 'y' });
    await expect(
      workItemsService.setImportedStatus(item.id, 'not_a_status', fx.ctx),
    ).rejects.toBeInstanceOf(UnknownStatusError);
  });
});
