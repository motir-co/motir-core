import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { db } from '@/lib/db';
import { parseAppChangeTurn, type AppChangeTurnContext } from '@/lib/ai/appChangeTurn';
import { MotirAiOutOfCreditsError } from '@/lib/ai/errors';
import type { AiJobsFixture, ChangeTurnJobOutcome } from '@/lib/test-ai-jobs-mock';

// The in-repo motir-ai mock's `app_change_turn` arm (Story MOTIR-9816 · MOTIR-13579),
// crossed on the WIRE by the real `submitJob` / `getJob` through the undici intercept
// the acceptance lane installs. It proves the lane can script every reply the Change
// conversation branches on.

const ORIGIN = 'http://motir-ai.change-mock.test';
let fixturePath: string;
let agent: MockAgent;

beforeAll(async () => {
  fixturePath = join(mkdtempSync(join(tmpdir(), 'motir-change-mock-')), 'jobs.json');
  vi.stubEnv('MOTIR_AI_URL', ORIGIN);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token-test');
  vi.stubEnv('MOTIR_AI_JOBS_FIXTURE_PATH', fixturePath);
  agent = new MockAgent();
  agent.disableNetConnect();
  agent.enableNetConnect(/localhost|127\.0\.0\.1/);
  setGlobalDispatcher(agent);
  const { installAiJobsBoundaryMock } = await import('@/lib/test-ai-jobs-mock');
  installAiJobsBoundaryMock(agent);
});

beforeEach(() => writeFileSync(fixturePath, '{}'));

afterAll(async () => {
  vi.unstubAllEnvs();
  await agent.close();
  await db.$disconnect();
});

const { getJob, submitJob } = await import('@/lib/ai/motirAiClient');

// An org with no row: its switches evaluate as "no organization", which the submit's
// kill-switch check lets through.
const tenant = {
  organizationId: 'org-change-mock-none',
  isMeta: false,
  internalBilling: false,
  workspaceId: 'ws-1',
  projectId: 'proj-1',
  projectKey: 'ACME',
  sourceLanguage: 'en' as const,
  contentLanguage: 'en' as const,
};
const appChange: AppChangeTurnContext = {
  hostingUseCase: 'internal_tool',
  manifest: { entities: [], screens: [] },
  extensionPoints: { allowed: ['features/**'], offLimits: ['lib/auth/**'] },
  turns: [{ role: 'person', text: 'Add a due date.' }],
};

function declare(change: ChangeTurnJobOutcome[]): void {
  writeFileSync(fixturePath, JSON.stringify({ change } satisfies AiJobsFixture));
}
const submit = () => submitJob('app_change_turn', tenant, { appChange }, { userId: 'user-1' });
const submitted = () =>
  (JSON.parse(readFileSync(fixturePath, 'utf8')) as AiJobsFixture).submitted ?? [];

describe('the jobs mock — app_change_turn', () => {
  it('succeeds with NO result by default, which the settle reads as no reply', async () => {
    const { jobId } = await submit();
    const job = await getJob(jobId, 'proj-1');
    expect([job.status, job.result]).toEqual(['succeeded', null]);
    expect(parseAppChangeTurn(job.result?.appChangeTurn)).toBeNull();
    expect(submitted()).toMatchObject([{ kind: 'app_change_turn' }]);
  });

  it.each([
    [
      {
        kind: 'clarifying_question',
        questions: [{ text: 'Required?', suggestedAnswers: ['Yes', 'No'] }],
      },
    ],
    [{ kind: 'change_summary', summary: 'Invoices get a due date.' }],
    [{ kind: 'change_scope_refusal', outOfScope: ['sign-in'], refusal: 'That changes sign-in.' }],
  ])('answers the declared reply %o, consumed in order with the last repeating', async (reply) => {
    declare([{ status: 'running' }, { appChangeTurn: reply }]);
    const first = await getJob((await submit()).jobId, 'proj-1');
    expect([first.status, first.result]).toEqual(['running', null]);
    for (let i = 0; i < 2; i += 1) {
      const job = await getJob((await submit()).jobId, 'proj-1');
      expect(job.status).toBe('succeeded');
      expect(parseAppChangeTurn(job.result?.appChangeTurn)).toEqual(reply);
    }
  });

  it('refuses the submit out of credits when declared', async () => {
    declare([{ submit: 'out_of_credits' }]);
    await expect(submit()).rejects.toBeInstanceOf(MotirAiOutOfCreditsError);
    expect(submitted()).toMatchObject([{ kind: 'app_change_turn', refused: true }]);
  });

  it('fails the job when declared failed', async () => {
    declare([{ status: 'failed', appChangeTurn: { kind: 'change_summary', summary: 'x' } }]);
    const job = await getJob((await submit()).jobId, 'proj-1');
    expect([job.status, job.result]).toEqual(['failed', null]);
  });
});
