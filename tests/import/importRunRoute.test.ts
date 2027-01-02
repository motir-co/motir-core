import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { importService } from '@/lib/services/importService';
import { CsvConnector } from '@/lib/import/connectors';
import { ConnectorHttpError } from '@/lib/import/connectors/errors';
import type { ImportConnectionConfig } from '@/lib/dto/import';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { makeWorkItemFixture } from '../fixtures';

// How the run route leaves an import whose run did not finish (MOTIR-13885).
// Real Postgres; the session gate is the one thing stood in for.

const gate = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/lib/auth/requireCompliantSession', () => ({
  requireCompliantWorkspaceContext: async () => ({ ok: true, ctx: gate.ctx }),
}));

import { POST } from '@/app/api/import/[id]/run/route';

beforeEach(async () => {
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "work_item" RESTART IDENTITY CASCADE');
  await truncateAuthTables();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => db.$disconnect());

const CONNECTION: ImportConnectionConfig = {
  source: 'csv',
  filename: 'export.csv',
  content: ['Issue key,Summary', 'ACME-1,One', 'ACME-2,Two', 'ACME-3,Three'].join('\n'),
};

async function startRun() {
  const fx = await makeWorkItemFixture();
  const ctx: ServiceContext = fx.ctx;
  gate.ctx = ctx;
  const draft = await importService.createDraft({ projectId: fx.projectId, source: 'csv' }, ctx);
  const run = (signal?: AbortSignal) =>
    POST(
      new Request(`http://localhost/api/import/${draft.id}/run`, {
        method: 'POST',
        signal,
        body: JSON.stringify({ mapping: { defaultKind: 'task' }, connection: CONNECTION }),
      }),
      { params: Promise.resolve({ id: draft.id }) },
    );
  return { importId: draft.id, run };
}

/** A source that never answers: on the first page, or on the one after the file. */
function holdPage(which: 'first' | 'second') {
  const wholeFile = CsvConnector.prototype.listIssues;
  const spy = vi.spyOn(CsvConnector.prototype, 'listIssues');
  if (which === 'second') {
    spy.mockImplementationOnce(async function (this: CsvConnector, cursor) {
      return { ...(await wholeFile.call(this, cursor)), nextCursor: 'page-2' };
    });
  }
  spy.mockImplementationOnce(() => new Promise(() => {}));
  return spy;
}

const statusOf = async (id: string) =>
  (await adminDb.import.findUniqueOrThrow({ where: { id } })).status;

async function events(res: Response) {
  const text = await res.text();
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; externalId?: string; error?: string });
}

describe('POST /api/import/:id/run — a run that does not finish', () => {
  it('ends the stream with the source error and no summary, and the import can run again', async () => {
    const { importId, run } = await startRun();
    const wholeFile = CsvConnector.prototype.listIssues;
    vi.spyOn(CsvConnector.prototype, 'listIssues')
      .mockImplementationOnce(async function (this: CsvConnector, cursor) {
        return { ...(await wholeFile.call(this, cursor)), nextCursor: 'page-2' };
      })
      .mockRejectedValueOnce(new ConnectorHttpError(502, 'x', 'source returned 502'));

    const failed = await events(await run());
    expect(failed.at(-1)).toMatchObject({ externalId: '(run)', error: 'source returned 502' });
    expect(failed.some((e) => e.type === 'summary')).toBe(false);
    expect(await statusOf(importId)).toBe('failed');

    const again = await events(await run());
    expect(again.at(-1)).toMatchObject({ type: 'summary', status: 'succeeded' });
  });

  it('answers a source that fails on the first page with its status, and the import can run again', async () => {
    const { importId, run } = await startRun();
    vi.spyOn(CsvConnector.prototype, 'listIssues').mockRejectedValueOnce(
      new ConnectorHttpError(502, 'x', 'source returned 502'),
    );

    expect((await run()).status).toBe(502);
    expect(await statusOf(importId)).toBe('failed');
    expect((await events(await run())).at(-1)).toMatchObject({ status: 'succeeded' });
  });

  it('closes the import when the reader goes away part way', async () => {
    const { importId, run } = await startRun();
    const reader = (await run()).body!.getReader();
    await reader.read();
    await reader.cancel();

    await vi.waitFor(async () => expect(await statusOf(importId)).toBe('failed'), 10_000);
    expect((await events(await run())).at(-1)).toMatchObject({ status: 'succeeded' });
  });

  it('closes the import at once when the reader goes away while the source is still answering', async () => {
    const { importId, run } = await startRun();
    const listIssues = holdPage('second');
    const reader = (await run()).body!.getReader();
    for (let i = 0; i < 3; i++) await reader.read();
    await vi.waitFor(() => expect(listIssues).toHaveBeenCalledTimes(2));
    await reader.cancel();

    await vi.waitFor(async () => expect(await statusOf(importId)).toBe('failed'), 5_000);
    expect((await events(await run())).at(-1)).toMatchObject({ status: 'succeeded' });
  });

  it('closes the import when the request is dropped before the first page arrives', async () => {
    const { importId, run } = await startRun();
    const listIssues = holdPage('first');
    const request = new AbortController();
    const answer = run(request.signal);
    await vi.waitFor(() => expect(listIssues).toHaveBeenCalledTimes(1));
    request.abort();

    expect((await answer).status).toBe(499);
    expect(await statusOf(importId)).toBe('failed');
    expect((await events(await run())).at(-1)).toMatchObject({ status: 'succeeded' });
  });
});
