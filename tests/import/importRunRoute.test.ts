import { Children, isValidElement, type ReactNode } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { importService } from '@/lib/services/importService';
import { CsvConnector } from '@/lib/import/connectors';
import { ConnectorHttpError } from '@/lib/import/connectors/errors';
import { ImportSourceNotConnectedError } from '@/lib/import/errors';
import type { ImportConnectionConfig, ImportDto } from '@/lib/dto/import';
import * as jobDispatcher from '@/lib/jobs/engine/dispatcher';
import { importRun } from '@/lib/jobs/definitions/importRun';
import type { ImportRunRequestedData } from '@/lib/jobs/types';
import { workItemsService } from '@/lib/services/workItemsService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { JobTestEngine, type JobTestEngineOutcome } from '../helpers/jobs';
import { makeWorkItemFixture } from '../fixtures';

// An import runs in a background job, apart from the request that started it, and
// Stop is a request of its own (MOTIR-13898); a run that does not finish leaves the
// import able to run again (MOTIR-13885). Real Postgres; the session gate is the one
// thing stood in for, and the test does the worker's part.

const gate = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/lib/auth/requireCompliantSession', () => ({
  requireCompliantWorkspaceContext: async () =>
    gate.ctx
      ? { ok: true, ctx: gate.ctx }
      : { ok: false, response: new Response(null, { status: 401 }) },
}));
vi.mock('@/lib/auth', async (original) => ({
  ...(await original<typeof import('@/lib/auth')>()),
  getSession: async () => null,
}));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('@/lib/workspaces', async (original) => ({
  ...(await original<typeof import('@/lib/workspaces')>()),
  getWorkspaceContext: async () => gate.ctx,
}));

import { POST } from '@/app/api/import/[id]/run/route';
import { POST as STOP } from '@/app/api/import/[id]/stop/route';
import { GET } from '@/app/api/import/[id]/route';
import { loadImportWizard } from '@/app/(onboarding)/onboarding/import/_data';
import OnboardingImportPage from '@/app/(onboarding)/onboarding/import/page';
import {
  ImportWizard,
  type ImportWizardProps,
} from '@/app/(onboarding)/onboarding/import/_components/ImportWizard';
import { IMPORT_RUN_LEASE_MS } from '@/lib/import/engine/importRunLease';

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

interface Started {
  importId: string;
  projectId: string;
  ctx: ServiceContext;
  /** POST …/run. */
  run: (body?: unknown) => Promise<Response>;
  /** POST …/stop. */
  stop: () => Promise<Response>;
  /** GET …/:id. */
  read: () => Promise<ImportDto>;
  /** What the worker does with the newest event the import's claim committed. */
  work: () => Promise<JobTestEngineOutcome>;
}

async function makeImport(connection: ImportConnectionConfig = CONNECTION): Promise<Started> {
  const fx = await makeWorkItemFixture();
  const ctx: ServiceContext = fx.ctx;
  gate.ctx = ctx;
  const { id } = await importService.createDraft(
    { projectId: fx.projectId, source: connection.source },
    ctx,
  );
  const params = { params: Promise.resolve({ id }) };
  const post = (path: string, body?: string) =>
    new Request(`http://localhost/api/import/${id}/${path}`, { method: 'POST', body });
  return {
    importId: id,
    projectId: fx.projectId,
    ctx,
    run: (body = { mapping: { defaultKind: 'task' }, connection }) =>
      POST(post('run', typeof body === 'string' ? body : JSON.stringify(body)), params),
    stop: () => STOP(post('stop'), params),
    read: async () => (await GET(new Request(`http://localhost/api/import/${id}`), params)).json(),
    work: async () => {
      const [event] = await queued(id);
      return new JobTestEngine({
        function: importRun,
        events: [{ name: 'import/run.requested', data: event }],
      }).execute();
    },
  };
}

/** The import's run events, newest first, as the queue holds them. */
async function queued(importId: string): Promise<ImportRunRequestedData[]> {
  const rows = await adminDb.jobEvent.findMany({
    where: { name: 'import/run.requested' },
    orderBy: { receivedAt: 'desc' },
  });
  return rows
    .map((r) => r.data as unknown as ImportRunRequestedData)
    .filter((d) => d.importId === importId);
}

const titles = async (projectId: string) =>
  (await adminDb.workItem.findMany({ where: { projectId }, orderBy: { title: 'asc' } })).map(
    (w) => w.title,
  );

describe('POST /api/import/:id/run', () => {
  it('answers at once with the running import, and the job brings the issues in', async () => {
    const { importId, projectId, run, read, work } = await makeImport();

    const res = await run();
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      id: importId,
      status: 'running',
      counts: { created: 0 },
    });
    // Nothing of the import depends on the request that started it.
    expect(await titles(projectId)).toEqual([]);
    expect(await queued(importId)).toHaveLength(1);

    expect((await work()).result).toEqual({ importId, status: 'succeeded' });
    expect(await titles(projectId)).toEqual(['One', 'Three', 'Two']);
    const finished = await read();
    expect(finished).toMatchObject({ status: 'succeeded', counts: { created: 3 } });
    expect(finished.progress.log).toEqual([
      { externalId: 'ACME-1', plan: 'create', failed: false },
      { externalId: 'ACME-2', plan: 'create', failed: false },
      { externalId: 'ACME-3', plan: 'create', failed: false },
    ]);
  });

  it('keeps the connection only while the run needs it, and never answers it', async () => {
    const { importId, run, read, work } = await makeImport();
    await run();
    const stored = () => adminDb.import.findUniqueOrThrow({ where: { id: importId } });
    expect((await stored()).runConnection).toEqual(CONNECTION);
    expect(JSON.stringify(await read())).not.toContain('Issue key,Summary');

    await work();
    expect((await stored()).runConnection).toBeNull();
  });

  it('refuses a second run while one is going, and queues nothing for it', async () => {
    const { importId, run } = await makeImport();
    await run();

    const again = await run();
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ code: 'IMPORT_ALREADY_RUNNING' });
    expect(await queued(importId)).toHaveLength(1);
  });

  it('does not claim the import when its job cannot be queued', async () => {
    const { run, read } = await makeImport();
    vi.spyOn(jobDispatcher, 'enqueueEventInTransaction').mockRejectedValueOnce(new Error('queue'));

    await expect(run()).rejects.toThrow('queue');
    expect((await read()).status).toBe('draft');
  });

  it('refuses a source that is not connected before anything starts', async () => {
    const { run, read } = await makeImport({ source: 'github', owner: 'acme', repo: 'web' });
    expect((await run()).status).toBe(422);
    expect((await read()).status).toBe('draft');
  });

  it.each([['not json'], [{}], [{ connection: 'csv' }]])('refuses the body %j', async (body) => {
    const { run } = await makeImport();
    expect((await run(body)).status).toBe(400);
  });
});

describe('a run that does not finish', () => {
  it('closes as failed with the reason when the source fails part way, and can run again', async () => {
    const { run, read, work } = await makeImport();
    const wholeFile = CsvConnector.prototype.listIssues;
    vi.spyOn(CsvConnector.prototype, 'listIssues')
      .mockImplementationOnce(async function (this: CsvConnector, cursor) {
        return { ...(await wholeFile.call(this, cursor)), nextCursor: 'page-2' };
      })
      .mockRejectedValueOnce(new ConnectorHttpError(502, 'x', 'source returned 502'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await run();

    // The source's failure is the import's outcome, not the job's.
    expect((await work()).result).toMatchObject({ status: 'failed' });
    expect(await read()).toMatchObject({
      status: 'failed',
      counts: { created: 3 },
      progress: { errorCode: 'CONNECTOR_HTTP' },
    });

    expect((await run()).status).toBe(202);
    await work();
    expect(await read()).toMatchObject({
      status: 'succeeded',
      counts: { created: 0, skipped: 3 },
      progress: { errorCode: null },
    });
  });

  it('closes as failed when the source is no longer connected once the job starts', async () => {
    const { run, read, work } = await makeImport();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await run();
    vi.spyOn(importService, 'buildConnector').mockRejectedValueOnce(
      new ImportSourceNotConnectedError('csv'),
    );

    expect((await work()).result).toMatchObject({ status: 'failed' });
    expect(await read()).toMatchObject({
      status: 'failed',
      progress: { errorCode: 'IMPORT_SOURCE_NOT_CONNECTED' },
    });
  });

  it('fails the job too when the failure is ours', async () => {
    const { run, read, work } = await makeImport();
    await run();
    vi.spyOn(CsvConnector.prototype, 'listIssues').mockRejectedValueOnce(new Error('bug'));

    expect((await work()).error?.message).toBe('bug');
    expect(await read()).toMatchObject({ status: 'failed', progress: { errorCode: 'UNKNOWN' } });
  });

  it('does nothing for a run that has ended or was replaced', async () => {
    const { importId, run, read, work } = await makeImport();
    await run();
    const [first] = await queued(importId);
    await work();
    await run();

    expect(await importService.executeRun(first!)).toEqual({ importId, status: 'superseded' });
    expect((await read()).status).toBe('running');
  });
});

describe('POST /api/import/:id/stop', () => {
  /** Ask for the stop while the run is between its first and second issue. */
  function stopAfterFirstIssue(stop: () => Promise<Response>): Promise<ImportDto>[] {
    const answers: Promise<ImportDto>[] = [];
    const create = workItemsService.createWorkItem;
    vi.spyOn(workItemsService, 'createWorkItem').mockImplementationOnce(async (input, ctx) => {
      const item = await create.call(workItemsService, input, ctx);
      const answer = stop().then((res) => res.json() as Promise<ImportDto>);
      answers.push(answer);
      await answer;
      return item;
    });
    return answers;
  }

  it('ends the run before its next issue, keeps what it imported, and can import the rest', async () => {
    const { projectId, run, stop, read, work } = await makeImport();
    await run();
    const answers = stopAfterFirstIssue(stop);

    expect((await work()).result).toMatchObject({ status: 'stopped' });
    expect(await answers[0]).toMatchObject({ status: 'running', stopRequested: true });
    expect(await titles(projectId)).toEqual(['One']);
    expect(await read()).toMatchObject({
      status: 'stopped',
      stopRequested: false,
      counts: { created: 1, updated: 0, skipped: 0, failed: 0 },
    });

    await run();
    await work();
    expect(await read()).toMatchObject({ status: 'succeeded', counts: { created: 2, skipped: 1 } });
    expect(await titles(projectId)).toEqual(['One', 'Three', 'Two']);
  });

  it('leaves the parent of an imported issue to the next run', async () => {
    const connection: ImportConnectionConfig = {
      source: 'csv',
      filename: 'export.csv',
      content: [
        'Issue key,Summary,Type,Parent',
        'ACME-1,Child,Task,ACME-2',
        'ACME-2,Parent,Story,',
      ].join('\n'),
    };
    const body = { connection, mapping: { typeToKind: { task: 'task', story: 'story' } } };
    const { projectId, run, stop, work } = await makeImport(connection);
    await run(body);
    stopAfterFirstIssue(stop);
    await work();
    await run(body);
    await work();

    const items = await adminDb.workItem.findMany({ where: { projectId } });
    const byTitle = (title: string) => items.find((w) => w.title === title)!;
    expect(byTitle('Child').parentId).toBe(byTitle('Parent').id);
  });

  it('ends at once a run that is waiting for a source that does not answer', async () => {
    const { projectId, run, stop, read, work } = await makeImport();
    const wholeFile = CsvConnector.prototype.listIssues;
    let failPage = (_: Error): void => {};
    const listIssues = vi
      .spyOn(CsvConnector.prototype, 'listIssues')
      .mockImplementationOnce(async function (this: CsvConnector, cursor) {
        return { ...(await wholeFile.call(this, cursor)), nextCursor: 'page-2' };
      })
      .mockImplementationOnce(() => new Promise((_, reject) => (failPage = reject)));
    await run();
    const job = work();
    await vi.waitFor(() => expect(listIssues).toHaveBeenCalledTimes(2), 10_000);
    await stop();

    expect((await job).result).toMatchObject({ status: 'stopped' });
    expect(await read()).toMatchObject({ status: 'stopped', counts: { created: 3 } });
    // The page nobody waits for any more fails unseen.
    failPage(new Error('source timed out'));

    expect((await run()).status).toBe(202);
    expect((await work()).result).toMatchObject({ status: 'succeeded' });
    expect(await titles(projectId)).toEqual(['One', 'Two', 'Three'].sort());
  });

  it('ends a run whose job had not begun', async () => {
    const { projectId, run, stop, read, work } = await makeImport();
    await run();
    await stop();
    await work();
    expect((await read()).status).toBe('stopped');
    expect(await titles(projectId)).toEqual([]);
  });

  it('answers an import that is not running as it is', async () => {
    const { stop } = await makeImport();
    const res = await stop();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'draft', stopRequested: false });
  });

  it('answers 404 for an import of another workspace', async () => {
    const { stop } = await makeImport();
    gate.ctx = (await makeWorkItemFixture({ identifier: 'OTHER' })).ctx;
    expect((await stop()).status).toBe(404);
  });

  it('answers 401 to somebody signed out', async () => {
    const { stop } = await makeImport();
    gate.ctx = null;
    expect((await stop()).status).toBe(401);
  });
});

/** The props the page hands the wizard, wherever in its layout it puts it. */
function wizardProps(node: ReactNode): ImportWizardProps | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    if (child.type === ImportWizard) return child.props as unknown as ImportWizardProps;
    const inside = wizardProps(child.props.children);
    if (inside) return inside;
  }
  return undefined;
}

describe('importService.getRunningImport', () => {
  it('finds the import that is running, and nothing once it has ended', async () => {
    const { importId, projectId, ctx, run, work } = await makeImport();
    expect(await importService.getRunningImport(projectId, ctx)).toBeNull();
    await run();
    expect(await importService.getRunningImport(projectId, ctx)).toMatchObject({ id: importId });
    await work();
    expect(await importService.getRunningImport(projectId, ctx)).toBeNull();
  });

  it('finds it behind a newer draft, and not once its worker is dead', async () => {
    const { importId, projectId, ctx, run } = await makeImport();
    await run();
    await importService.createDraft({ projectId, source: 'csv' }, ctx);
    expect(await importService.getRunningImport(projectId, ctx)).toMatchObject({ id: importId });

    const updatedAt = new Date(Date.now() - IMPORT_RUN_LEASE_MS - 1_000);
    await adminDb.import.update({ where: { id: importId }, data: { updatedAt } });
    expect(await importService.getRunningImport(projectId, ctx)).toBeNull();
  });

  it.each([{}, { jira: 'connected' }, { import: 'linear_connected' }])(
    'is what the page opens on at the address %j',
    async (params) => {
      const { importId, run } = await makeImport();
      await run();
      const page = await OnboardingImportPage({ searchParams: Promise.resolve(params) });
      expect(wizardProps(page)?.runningImportId).toBe(importId);
    },
  );

  it('is what the import page opens on', async () => {
    const { importId, projectId, run, work } = await makeImport();
    const opened = async () => {
      const page = await loadImportWizard({ projectId });
      if (page.kind !== 'wizard') throw new Error(page.kind);
      return page.data.runningImport?.id ?? null;
    };
    expect(await opened()).toBeNull();
    await run();
    expect(await opened()).toBe(importId);
    await work();
    expect(await opened()).toBeNull();
  });
});
