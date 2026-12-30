import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DirectRunCreditOutcome,
  GenerationJobCheckInAnswer,
  GenerationJobStatus,
} from '@/generated/prisma/client';
import { adminDb } from '../helpers/adminDb';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { truncateAuthTables } from '../helpers/db';

// What a stop and a budget check-in are written down as (Story MOTIR-13273 · MOTIR-13746),
// pinned through the catalog of the real Postgres: the two appended job statuses, the
// answer vocabulary, the run credit's `stopped` outcome, the five nullable columns and what
// happens to a stop request when the person who asked is removed.

async function enumLabels(typeName: string): Promise<string[]> {
  const rows = await adminDb.$queryRaw<{ enumlabel: string }[]>`
    SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = ${typeName} ORDER BY e.enumsortorder
  `;
  return rows.map((row) => row.enumlabel);
}

beforeEach(async () => {
  await truncateAuthTables();
});
afterAll(async () => {
  await adminDb.$disconnect();
});

describe('the vocabularies', () => {
  it('appends stopped then paused to the five job statuses', async () => {
    const labels = await enumLabels('generation_job_status');
    expect(labels).toEqual([
      'queued',
      'running',
      'succeeded',
      'failed',
      'stopped_for_no_credit',
      'stopped',
      'paused',
    ]);
    expect(Object.values(GenerationJobStatus)).toEqual(labels);
  });

  it('holds exactly two check-in answers', async () => {
    expect(await enumLabels('generation_job_check_in_answer')).toEqual([
      'keep_building',
      'finish_up',
    ]);
    expect(Object.values(GenerationJobCheckInAnswer)).toEqual(['keep_building', 'finish_up']);
  });

  it('gives a run credit a stopped ending, and no paused one', async () => {
    const labels = await enumLabels('direct_run_credit_outcome');
    expect(labels).toEqual(['succeeded', 'failed', 'stopped_for_no_credit', 'stopped']);
    expect(Object.values(DirectRunCreditOutcome)).toEqual(labels);
  });
});

describe('the job row', () => {
  it('carries the request, the pause, the answer and the snapshot, each nullable with no default', async () => {
    const rows = await adminDb.$queryRaw<{ shape: string }[]>`
      SELECT column_name || ':' || udt_name || ':' || is_nullable || ':' || coalesce(column_default, '') AS shape
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'generation_job'
         AND column_name IN ('stop_requested_by_user_id', 'stop_requested_at', 'paused_at',
                             'check_in_answer', 'resume_snapshot')
       ORDER BY column_name
    `;
    expect(rows.map((row) => row.shape)).toEqual([
      'check_in_answer:generation_job_check_in_answer:YES:',
      'paused_at:timestamp:YES:',
      'resume_snapshot:jsonb:YES:',
      'stop_requested_at:timestamp:YES:',
      'stop_requested_by_user_id:text:YES:',
    ]);
  });

  it('keeps its status and the time of the request when the person who stopped it is removed', async () => {
    const fx = await makeWorkItemFixture();
    const asker = await adminDb.user.create({
      data: {
        name: 'Leaving Soon',
        email: `leaving-${Date.now()}@example.com`,
        emailVerified: true,
      },
    });
    const asked = new Date('2026-12-29T10:00:00.000Z');
    const job = await adminDb.generationJob.create({
      data: {
        workspaceId: fx.workspaceId,
        projectId: 'project-gone',
        projectRepositoryId: 'repository-gone',
        hostingUseCase: 'mvp',
        reportTokenHash: 'hash',
        status: 'stopped',
        stopRequestedByUserId: asker.id,
        stopRequestedAt: asked,
      },
    });
    await adminDb.user.delete({ where: { id: asker.id } });

    const after = await adminDb.generationJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(after).toMatchObject({
      status: 'stopped',
      stopRequestedByUserId: null,
      stopRequestedAt: asked,
      pausedAt: null,
      checkInAnswer: null,
      resumeSnapshot: null,
    });
  });
});
